import { NextResponse } from "next/server";
import { POST as extractSingleModel } from "../extract/route";

export const maxDuration = 300;

type ModelId = "MODEL_1" | "MODEL_2";

const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
// Mỗi model chỉ được chạy một lần trong 25 giây; nếu lỗi tạm thời hoặc timeout
// thì chuyển sang model thay thế cũng trong tối đa 25 giây.
const MODEL_TOTAL_BUDGET_MS = 25_000;
const REASSIGNMENT_TIMEOUT_MS = 25_000;

function primaryModelName(modelId: ModelId) {
  return modelId === "MODEL_1" ? "gemini-3.1-flash-lite" : "gemini-3.5-flash-lite";
}

function alternateModelName(modelId: ModelId) {
  return modelId === "MODEL_1" ? "gemini-3.5-flash-lite" : "gemini-3.1-flash-lite";
}

function actualModelName(result: any) {
  return result?.data?.performance?.modelName || result?.modelName || null;
}

function isQuotaExhaustionResult(result: any) {
  const message = String(result?.data?.error || "");
  return Number(result?.status || result?.data?.upstreamStatus) === 429 ||
    /RESOURCE_EXHAUSTED|quota(?:\s+|_).*?(?:exceed|exhaust)|rate limit/i.test(message);
}

function shouldSwitchAwayFromModel(result: any) {
  const status = Number(result?.status || result?.data?.upstreamStatus || 0);
  const message = String(result?.data?.error || "");
  return isQuotaExhaustionResult(result) ||
    [429, 500, 502, 503, 504].includes(status) ||
    /high demand|overloaded|temporarily unavailable|try again later|service unavailable|timed out|timeout|không trả kết quả trong thời gian/i.test(message);
}

function explainModelFailure(result: any) {
  const status = Number(result?.status || result?.data?.upstreamStatus || 0);
  const message = String(result?.data?.error || "").trim();
  if (isQuotaExhaustionResult(result)) return "Hết quota hoặc bị giới hạn rate limit; hãy đổi API key/model hoặc chờ quota được cấp lại.";
  if (status === 503 || /high demand|overloaded|temporarily unavailable|service unavailable/i.test(message)) {
    return "Model đang high demand hoặc tạm thời không khả dụng; hệ thống đã thử model thay thế.";
  }
  if (status === 504 || /timed out|timeout|không trả kết quả trong thời gian/i.test(message)) {
    return "Model không trả kết quả trong 25 giây; hệ thống đã thử model thay thế nhưng chưa nhận được phản hồi.";
  }
  return message || `Model lỗi không xác định (HTTP ${status || "unknown"}).`;
}

function safeDiagnosticMessage(value: unknown) {
  return String(value ?? "Lỗi không xác định")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_API_KEY]")
    .slice(0, 500);
}

const sleep = (milliseconds: number) =>
  new Promise(resolve => setTimeout(resolve, milliseconds));

function isRetryableModelError(status: number, data: any) {
  const message = String(data?.error || "");
  return Boolean(data?.retryable) ||
    RETRYABLE_STATUSES.has(status) ||
    /high demand|resource exhausted|unavailable|temporarily|overloaded|try again/i.test(message);
}

function getRetryAfterMs(response: Response) {
  const retryAfter = response.headers.get("retry-after");
  if (!retryAfter) return null;

  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);

  const dateMs = Date.parse(retryAfter);
  return Number.isFinite(dateMs)
    ? Math.max(0, dateMs - Date.now())
    : null;
}

async function callModelWithRetry(
  payload: any,
  modelId: ModelId,
  selectedModelName = primaryModelName(modelId),
  maxAttempts = 1,
  totalBudgetMs = MODEL_TOTAL_BUDGET_MS
) {
  let lastData: any = { error: `${modelId} không trả về kết quả.` };
  let lastStatus = 500;
  let totalWaitMs = 0;
  let attempts = 0;
  const startedAt = Date.now();
  const deadline = startedAt + totalBudgetMs;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    attempts = attempt;
    const response = await extractSingleModel(
      new Request("http://internal.local/api/extract", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...payload,
          modelId,
          internalModelName: selectedModelName,
          internalTimeoutMs: remainingMs
        })
      })
    );
    const data = await response.json();

    if (response.ok) {
      return {
        modelId,
        modelName: selectedModelName,
        ok: true,
        data,
        attempts: attempt,
        totalWaitMs
      };
    }

    lastData = data;
    lastStatus = Number(data?.upstreamStatus || response.status || 500);
    console.warn("[KSK Model Attempt Failed]", {
      modelId,
      attempt,
      maxAttempts,
      httpStatus: response.status,
      upstreamStatus: lastStatus,
      retryable: isRetryableModelError(lastStatus, data),
      error: safeDiagnosticMessage(data?.error),
      elapsedMs: Date.now() - startedAt
    });

    if (!isRetryableModelError(lastStatus, data) || attempt === maxAttempts || Date.now() >= deadline) {
      break;
    }

    const retryAfterMs = getRetryAfterMs(response);
    const exponentialMs = Math.min(16000, 1000 * (2 ** (attempt - 1)));
    const jitterMs = Math.floor(Math.random() * 1000);
    const waitMs = Math.min(
      30000,
      retryAfterMs ?? exponentialMs + jitterMs,
      Math.max(0, deadline - Date.now())
    );
    totalWaitMs += waitMs;
    console.warn("[KSK Gemini Retry]", {
      modelId,
      attempt,
      nextAttempt: attempt + 1,
      status: lastStatus,
      waitMs
    });
    await sleep(waitMs);
  }

  return {
    modelId,
    modelName: selectedModelName,
    ok: false,
    data: lastData,
    status: lastStatus,
    attempts,
    totalWaitMs
  };
}

/**
 * Browser gửi một payload ảnh duy nhất. M1 và M2 chạy song song lần đầu;
 * nếu một model gặp lỗi tạm thời thì chỉ model đó được retry ở server.
 */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    let payload: any;
    if (request.headers.get("content-type")?.includes("multipart/form-data")) {
      const form = await request.formData();
      const metadataText = String(form.get("metadata") || "{}");
      const metadata = JSON.parse(metadataText);
      const pageNumbers = Array.isArray(metadata?.pageNumbers) ? metadata.pageNumbers : [];
      const pages = await Promise.all(pageNumbers.map(async (_pageNumber: number, index: number) => {
        const image = form.get(`page_${index}`);
        if (!(image instanceof Blob)) throw new Error(`Thiếu ảnh nhị phân của trang batch ${index}.`);
        const bytes = Buffer.from(await image.arrayBuffer());
        return { pageNumber: Number(pageNumbers[index]), base64: `data:${image.type || "image/jpeg"};base64,${bytes.toString("base64")}` };
      }));
      payload = { ...metadata, pages };
    } else {
      // Hỗ trợ JSON cũ trong thời gian chuyển transport; request mới từ web dùng multipart.
      payload = await request.json();
    }
    const requestBytes = Number(request.headers.get("content-length")) || new TextEncoder().encode(JSON.stringify(payload)).byteLength;
    const imageBase64Chars = Array.isArray(payload?.pages)
      ? payload.pages.reduce((sum: number, page: any) => sum + String(page?.base64 || "").length, 0)
      : 0;
    const respondWithTransferLog = (body: any, status = 200) => {
      if (process.env.NODE_ENV !== "production") {
        const responseBytes = new TextEncoder().encode(JSON.stringify(body)).byteLength;
        console.info("[KSK Local Transfer] /api/extract-dual", {
          requestBytes,
          responseBytes,
          pageCount: Array.isArray(payload?.pages) ? payload.pages.length : 0,
          imageBase64Chars,
          status
        });
      }
      return NextResponse.json(body, { status });
    };

    const failedResult = (modelId: ModelId, message: string) => ({
      modelId,
      ok: false,
      data: { error: message },
      status: 504,
      attempts: 0,
      totalWaitMs: 0
    });
    const model1Promise = callModelWithRetry(payload, "MODEL_1")
      .catch(error => failedResult("MODEL_1", error?.message || "MODEL_1 không trả về kết quả."));
    const model2Promise = callModelWithRetry(payload, "MODEL_2")
      .catch(error => failedResult("MODEL_2", error?.message || "MODEL_2 không trả về kết quả."));

    const firstResult = await Promise.race([
      model1Promise.then(result => ({ modelId: "MODEL_1" as ModelId, result })),
      model2Promise.then(result => ({ modelId: "MODEL_2" as ModelId, result }))
    ]);

    let model1Result: any;
    let model2Result: any;
    if (firstResult.result.ok) {
      const otherPromise = firstResult.modelId === "MODEL_1" ? model2Promise : model1Promise;
      const waitingModel = firstResult.modelId === "MODEL_1" ? "MODEL_2" : "MODEL_1";
      const waitStartedAt = Date.now();
      console.info("[KSK Waiting For Model Result]", {
        completedModel: firstResult.modelId,
        waitingModel,
        maxWaitMs: MODEL_TOTAL_BUDGET_MS
      });
      // Chỉ kết luận model lỗi sau khi chính callModelWithRetry kết thúc.
      // Tránh biến model chậm thành lỗi giả khi partial grace window vừa hết.
      const other = await otherPromise;
      console.info("[KSK Waited Model Completed]", {
        modelId: waitingModel,
        available: other.ok,
        attempts: other.attempts,
        status: other.status ?? 200,
        waitMs: Date.now() - waitStartedAt,
        error: other.ok ? null : safeDiagnosticMessage(other.data?.error)
      });
      model1Result = firstResult.modelId === "MODEL_1" ? firstResult.result : other;
      model2Result = firstResult.modelId === "MODEL_2" ? firstResult.result : other;
    } else {
      [model1Result, model2Result] = await Promise.all([model1Promise, model2Promise]);
    }

    if (shouldSwitchAwayFromModel(model1Result) || shouldSwitchAwayFromModel(model2Result)) {
      const initialModel1Result = model1Result;
      const initialModel2Result = model2Result;
      console.warn("[KSK Model Pair Reassignment] Model unavailable/high demand; trying the swapped distinct pair", {
        model1: { selected: primaryModelName("MODEL_1"), switchRequired: shouldSwitchAwayFromModel(initialModel1Result) },
        model2: { selected: primaryModelName("MODEL_2"), switchRequired: shouldSwitchAwayFromModel(initialModel2Result) }
      });

      const [alternateModel1Result, alternateModel2Result] = await Promise.all([
        callModelWithRetry(payload, "MODEL_1", alternateModelName("MODEL_1"), 1, REASSIGNMENT_TIMEOUT_MS)
          .catch(error => failedResult("MODEL_1", error?.message || "MODEL_1 fallback không trả về kết quả.")),
        callModelWithRetry(payload, "MODEL_2", alternateModelName("MODEL_2"), 1, REASSIGNMENT_TIMEOUT_MS)
          .catch(error => failedResult("MODEL_2", error?.message || "MODEL_2 fallback không trả về kết quả."))
      ]);

      const model1Candidates = [initialModel1Result, alternateModel1Result].filter(result => result.ok);
      const model2Candidates = [initialModel2Result, alternateModel2Result].filter(result => result.ok);
      const distinctPairs = model1Candidates.flatMap(model1Candidate =>
        model2Candidates
          .filter(model2Candidate => actualModelName(model1Candidate) !== actualModelName(model2Candidate))
          .map(model2Candidate => ({ model1Candidate, model2Candidate }))
      );

      if (distinctPairs.length > 0) {
        distinctPairs.sort((left, right) => {
          const leftReassignments = Number(left.model1Candidate === alternateModel1Result) + Number(left.model2Candidate === alternateModel2Result);
          const rightReassignments = Number(right.model1Candidate === alternateModel1Result) + Number(right.model2Candidate === alternateModel2Result);
          return leftReassignments - rightReassignments;
        });
        model1Result = distinctPairs[0].model1Candidate;
        model2Result = distinctPairs[0].model2Candidate;
      } else {
        const successfulCandidates = [
          ...model1Candidates.map(result => ({ modelId: "MODEL_1" as ModelId, result, reassigned: result === alternateModel1Result })),
          ...model2Candidates.map(result => ({ modelId: "MODEL_2" as ModelId, result, reassigned: result === alternateModel2Result }))
        ].sort((left, right) => Number(left.reassigned) - Number(right.reassigned));
        const onlySafeSuccess = successfulCandidates[0];
        if (onlySafeSuccess?.modelId === "MODEL_1") {
          model1Result = onlySafeSuccess.result;
          model2Result = failedResult("MODEL_2", "Không dùng kết quả trùng model với MODEL_1; giữ cặp model khác nhau để đối chiếu.");
        } else if (onlySafeSuccess?.modelId === "MODEL_2") {
          model1Result = failedResult("MODEL_1", "Không dùng kết quả trùng model với MODEL_2; giữ cặp model khác nhau để đối chiếu.");
          model2Result = onlySafeSuccess.result;
        }
      }
    }

    if (
      model1Result.ok &&
      model2Result.ok &&
      actualModelName(model1Result) &&
      actualModelName(model1Result) === actualModelName(model2Result)
    ) {
      console.error("[KSK Model Pair Safety] Refusing to return two results from the same model", {
        modelName: actualModelName(model1Result)
      });
      model2Result = failedResult("MODEL_2", "Hai model đang trùng model; đã bỏ kết quả MODEL_2 để không tạo đối chiếu giả.");
    }

    const model1 = {
      ...(model1Result.data || {}),
      patients: Array.isArray(model1Result.data?.patients)
        ? model1Result.data.patients
        : [],
      available: model1Result.ok,
      attempts: model1Result.attempts,
      retryWaitMs: model1Result.totalWaitMs,
      error: model1Result.ok ? undefined : explainModelFailure(model1Result)
    };
    const model2 = {
      ...(model2Result.data || {}),
      patients: Array.isArray(model2Result.data?.patients)
        ? model2Result.data.patients
        : [],
      available: model2Result.ok,
      attempts: model2Result.attempts,
      retryWaitMs: model2Result.totalWaitMs,
      error: model2Result.ok ? undefined : explainModelFailure(model2Result)
    };

    for (const result of [model1Result, model2Result]) {
      const model = result.modelId === "MODEL_1" ? model1 : model2;
      console.info("[KSK Model Batch Result]", {
        modelId: result.modelId,
        available: result.ok,
        attempts: result.attempts,
        retryWaitMs: result.totalWaitMs,
        status: result.status ?? 200,
        error: result.ok ? null : safeDiagnosticMessage(result.data?.error),
        modelName: model.performance?.modelName ?? null,
        modelVersion: model.performance?.modelVersion ?? null,
        patientCount: model.patients.length,
        nonEmptyValueCount: model.performance?.nonEmptyValueCount ?? null,
        fieldNonEmptyCounts: model.performance?.fieldNonEmptyCounts ?? null,
        finishReason: model.performance?.finishReason ?? null,
        promptBlockReason: model.performance?.promptBlockReason ?? null
      });
    }

    const failedModels = [model1Result, model2Result]
      .filter(result => !result.ok)
      .map(result => result.modelId);
    const hasSuccessfulModel = model1Result.ok || model2Result.ok;

    if (!hasSuccessfulModel) {
      return respondWithTransferLog(
        {
          error: "Cả MODEL_1 và MODEL_2 đều không xử lý được batch ảnh.",
          failedModels,
          model1,
          model2
        },
        503
      );
    }

    return respondWithTransferLog({
      model1,
      model2,
      partial: failedModels.length > 0,
      failedModels,
      performance: {
        model1: model1?.performance || null,
        model2: model2?.performance || null,
        model1Attempts: model1Result.attempts,
        model2Attempts: model2Result.attempts,
        model1RetryWaitMs: model1Result.totalWaitMs,
        model2RetryWaitMs: model2Result.totalWaitMs
      }
    });
  } catch (error: any) {
    return NextResponse.json(
      { error: error?.message || "Không thể chạy MODEL_1 và MODEL_2." },
      { status: 500 }
    );
  }
}
