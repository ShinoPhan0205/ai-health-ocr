import { del, get } from "@vercel/blob";
import { NextResponse } from "next/server";

export const maxDuration = 300;

const MODEL_NAME = "gemini-3.5-flash-lite";
const FALLBACK_MODEL_NAME = "gemini-3.1-flash-lite";
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const MAX_PDF_PAGES = 1000;

function isQuotaExhaustion(status: number, data: any) {
  const details = `${data?.error?.status || ""} ${data?.error?.message || ""}`;
  return status === 429 || /RESOURCE_EXHAUSTED|quota(?:\s+|_).*?(?:exceed|exhaust)|rate limit/i.test(details);
}

function shouldFallbackKey3(status: number, data: any) {
  const details = `${data?.error?.status || ""} ${data?.error?.message || ""}`;
  return isQuotaExhaustion(status, data) ||
    [429, 500, 502, 503, 504].includes(status) ||
    /high demand|overloaded|temporarily unavailable|service unavailable|try again later/i.test(details);
}

type ExcludedPage = { page: number; type: "LAB" | "ATTACHMENT" };
type PatientClassification = {
  segment_index: number;
  start_page: number;
  end_page: number;
  main_exam_pages: number[];
  excluded_pages: ExcludedPage[];
};
type ClassificationResult = {
  status: "OK" | "REVIEW_REQUIRED";
  total_pages: number;
  preamble_pages: number[];
  patients: PatientClassification[];
  unknown_pages: number[];
  error: string;
};

function uniqueSortedNumbers(values: unknown): number[] | null {
  if (!Array.isArray(values)) return null;
  const numbers = values.map(Number);
  if (numbers.some(value => !Number.isInteger(value) || value < 1)) return null;
  if (new Set(numbers).size !== numbers.length) return null;
  return [...numbers].sort((a, b) => a - b);
}

function validateClassification(
  raw: any,
  totalPages: number,
  options: { allowEmptyMainExamPages?: boolean } = {}
): { value?: ClassificationResult; error?: string } {
  if (!raw || typeof raw !== "object") return { error: "KEY 3 không trả về JSON object hợp lệ." };
  if (Number(raw.total_pages) !== totalPages) {
    return { error: `KEY 3 báo tổng ${raw.total_pages} trang, nhưng PDF gốc có ${totalPages} trang.` };
  }

  const unknownPages = uniqueSortedNumbers(raw.unknown_pages);
  if (!unknownPages) return { error: "Danh sách unknown_pages không hợp lệ." };
  if (raw.status !== "OK" && unknownPages.length === 0) {
    return {
      error: raw.error || `KEY 3 chưa phân loại chắc chắn ${unknownPages.length} trang. Hệ thống dừng để tránh sai ranh giới.`,
      value: {
        status: "REVIEW_REQUIRED",
        total_pages: totalPages,
        preamble_pages: Array.isArray(raw.preamble_pages) ? raw.preamble_pages : [],
        patients: Array.isArray(raw.patients) ? raw.patients : [],
        unknown_pages: unknownPages,
        error: String(raw.error || "Có trang cần kiểm tra thủ công.")
      }
    };
  }

  const preamblePages = uniqueSortedNumbers(raw.preamble_pages);
  if (!preamblePages || !Array.isArray(raw.patients) || raw.patients.length === 0) {
    return { error: "KEY 3 thiếu preamble_pages hoặc không tìm thấy hồ sơ nào." };
  }

  const patients: PatientClassification[] = [];
  const allAssigned = new Set<number>(preamblePages);

  // Trang mở đầu không thuộc hồ sơ chỉ được phép là một đoạn liên tục từ trang 1.
  if (preamblePages.some((page, index) => page !== index + 1)) {
    return { error: "Các trang preamble phải là dãy liên tục bắt đầu từ trang 1." };
  }

  const usedSegmentIndexes = new Set<number>();
  const patientDrafts: Array<{ segment_index: number; firstMainPage: number; mainPages: number[]; excludedPages: ExcludedPage[] }> = [];
  const missingMainExamPatients: Array<{ segment_index: number }> = [];
  for (let index = 0; index < raw.patients.length; index++) {
    const item = raw.patients[index];
    const rawSegmentIndex = Number(item?.segment_index);
    if (!Number.isInteger(rawSegmentIndex) || usedSegmentIndexes.has(rawSegmentIndex)) {
      return { error: `Mã hồ sơ bị thiếu hoặc trùng tại hồ sơ thứ ${index + 1}.` };
    }
    usedSegmentIndexes.add(rawSegmentIndex);
    const mainPages = uniqueSortedNumbers(item.main_exam_pages);
    if (options.allowEmptyMainExamPages && (!mainPages || mainPages.length === 0)) {
      missingMainExamPatients.push({ segment_index: rawSegmentIndex });
      continue;
    }
    if (!mainPages || mainPages.length === 0) return { error: `Hồ sơ ${index + 1} không có main_exam_pages hợp lệ.` };
    if (mainPages.some(page => page > totalPages)) return { error: `Trang MAIN_EXAM của hồ sơ ${index + 1} nằm ngoài PDF.` };
    if (mainPages.length > 15) return { error: `Hồ sơ ${index + 1} có ${mainPages.length} trang MAIN_EXAM, vượt giới hạn 15 trang.` };

    if (!Array.isArray(item.excluded_pages)) return { error: `excluded_pages của hồ sơ ${index + 1} không hợp lệ.` };
    const excludedPages: ExcludedPage[] = [];
    for (const excluded of item.excluded_pages) {
      const page = Number(excluded?.page);
      const type = excluded?.type;
      if (!Number.isInteger(page) || page < 1 || page > totalPages || (type !== "LAB" && type !== "ATTACHMENT")) {
        return { error: `Trang LAB/ATTACHMENT trong hồ sơ ${index + 1} có dữ liệu không hợp lệ.` };
      }
      excludedPages.push({ page, type });
    }

    // Prefer MAIN_EXAM when KEY 3 also labels the same page as an exclusion within this patient.
    // A page may be repeated in KEY 3's output across adjacent patient ranges.
    // Keep its first owner and remove the repeated assignment from later ranges.
    const uniqueMainPages = mainPages.filter(page => !allAssigned.has(page));
    const mainPageSet = new Set(uniqueMainPages);
    const deduplicatedExcludedPages = excludedPages.filter(item =>
      !mainPageSet.has(item.page) && !allAssigned.has(item.page)
    );
    if (uniqueMainPages.length === 0) {
      return { error: `Patient ${index + 1} has no unique MAIN_EXAM pages after removing duplicate assignments.` };
    }
    const localAssignments = [...uniqueMainPages, ...deduplicatedExcludedPages.map(item => item.page)];
    for (const page of localAssignments) allAssigned.add(page);
    patientDrafts.push({
      segment_index: rawSegmentIndex,
      firstMainPage: uniqueMainPages[0],
      mainPages: uniqueMainPages,
      excludedPages: deduplicatedExcludedPages.sort((a, b) => a.page - b.page)
    });
  }

  // Cho phép các trang của một hồ sơ bị scan lệch/thứ tự không liền nhau.
  // Sắp xếp hồ sơ theo trang MAIN_EXAM đầu tiên; M1/M2 sẽ nhận danh sách trang rời rạc.
  patientDrafts.sort((a, b) => a.firstMainPage - b.firstMainPage);
  // Trang không được phân loại sẽ được giữ trong phạm vi hồ sơ gần nhất và đánh dấu ATTACHMENT,
  // không gửi vào AI trích xuất trực tiếp nhằm tránh sai ranh giới hồ sơ bị cắt.
  for (const page of unknownPages) {
    const owner = [...patientDrafts].reverse().find(draft => draft.firstMainPage <= page) || patientDrafts[0];
    if (!owner) return { error: `Không xác định được hồ sơ chứa trang ${page}.` };
    if (!allAssigned.has(page)) {
      owner.excludedPages.push({ page, type: "ATTACHMENT" });
      allAssigned.add(page);
    }
  }
  if (!options.allowEmptyMainExamPages && allAssigned.size !== totalPages) {
    return { error: "Tổng hợp phân loại không bao phủ chính xác toàn bộ trang PDF." };
  }
  patientDrafts.forEach(draft => {
    const assignedPages = [...draft.mainPages, ...draft.excludedPages.map(page => page.page)];
    patients.push({
      segment_index: draft.segment_index,
      start_page: Math.min(...assignedPages),
      end_page: Math.max(...assignedPages),
      main_exam_pages: draft.mainPages,
      excluded_pages: draft.excludedPages.sort((a, b) => a.page - b.page)
    });
  });
  for (const missing of missingMainExamPatients) {
    patients.push({
      segment_index: missing.segment_index,
      start_page: 0,
      end_page: 0,
      main_exam_pages: [],
      excluded_pages: []
    });
  }
  patients.sort((a, b) => a.segment_index - b.segment_index);

  return {
    value: {
      status: "OK",
      total_pages: totalPages,
      preamble_pages: preamblePages,
      patients,
      unknown_pages: [],
      error: ""
    }
  };
}

async function uploadPdfToGemini(pdfBytes: Uint8Array, apiKey: string): Promise<{ name: string; uri: string }> {
  const startResponse = await fetch("https://generativelanguage.googleapis.com/upload/v1beta/files", {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(pdfBytes.byteLength),
      "X-Goog-Upload-Header-Content-Type": "application/pdf",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ file: { display_name: `ksk-key3-${Date.now()}` } })
  });
  if (!startResponse.ok) {
    const errorText = await startResponse.text();
    throw new Error(`Gemini Files API không khởi tạo được upload (${startResponse.status}): ${errorText.slice(0, 700)}`);
  }

  const uploadUrl = startResponse.headers.get("x-goog-upload-url");
  if (!uploadUrl) throw new Error("Gemini Files API không trả về URL upload tiếp tục.");

  const finalizeResponse = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
      "Content-Type": "application/pdf"
    },
    body: pdfBytes as BodyInit
  });
  const finalizeData = await finalizeResponse.json();
  if (!finalizeResponse.ok || !finalizeData?.file?.name || !finalizeData?.file?.uri) {
    throw new Error(`Gemini Files API upload thất bại (${finalizeResponse.status}): ${finalizeData?.error?.message || "Không nhận được file URI."}`);
  }
  return { name: finalizeData.file.name, uri: finalizeData.file.uri };
}

async function waitForGeminiFile(fileName: string, apiKey: string): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/${fileName}`, {
      headers: { "x-goog-api-key": apiKey },
      cache: "no-store"
    });
    const data = await response.json();
    if (!response.ok) throw new Error(`Không kiểm tra được trạng thái file Gemini: ${data?.error?.message || response.statusText}`);
    const state = data?.state || data?.file?.state;
    if (state === "ACTIVE") return;
    if (state === "FAILED") throw new Error("Gemini không xử lý được PDF đã upload.");
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  throw new Error("Gemini Files API xử lý PDF quá lâu; đã hết thời gian chờ trạng thái ACTIVE.");
}

function buildClassificationPrompt(totalPages: number, docType: "ADULT_18" | "STUDENT"): string {
  if (docType === "STUDENT") {
    return `Bạn là hệ thống phân loại trang PDF hồ sơ khám sức khỏe HỌC SINH tại Việt Nam. Bạn chỉ phân loại loại trang và ranh giới hồ sơ; KHÔNG trích xuất thông tin cá nhân hoặc dữ liệu y tế.

PDF có chính xác ${totalPages} trang. Tất cả số trang trong JSON bắt đầu từ 1 theo thứ tự trang PDF gốc.

CẤU TRÚC HỒ SƠ HỌC SINH: Mỗi hồ sơ mới bắt đầu bằng trang có tiêu đề “Giấy khám sức khỏe và khám sức khỏe định kỳ dùng cho người từ đủ 06 tuổi đến dưới 18 tuổi”. Tiêu đề này lặp lại ở đầu MỖI hồ sơ học sinh. Sau phiếu khám chính của học sinh đó mới đến phiếu xét nghiệm/phụ lục (nếu có), rồi mới đến hồ sơ học sinh tiếp theo.

CÁC LOẠI TRANG:
- MAIN_EXAM: mọi trang thuộc phiếu khám sức khỏe học sinh chính, gồm các trang thông tin cá nhân, tiền sử, khám lâm sàng, khám chuyên khoa và kết luận chung của cùng biểu mẫu.
- LAB: phiếu kết quả xét nghiệm và trang bảng chỉ số xét nghiệm/cận lâm sàng đính kèm sau khi phiếu khám chính kết thúc.
- ATTACHMENT: tài liệu phụ lục khác sau phiếu khám chính như siêu âm, X-quang, điện tim, giấy tờ bổ sung hoặc tài liệu không thuộc biểu mẫu khám chính.
- UNKNOWN: không thể xác định chắc chắn một trang thuộc loại nào.

QUY TẮC RANH GIỚI BẮT BUỘC:
1. Một hồ sơ học sinh LUÔN bắt đầu tại trang đầu tiên của một phiếu khám chính có tiêu đề dành cho người từ đủ 06 tuổi đến dưới 18 tuổi. Không dùng tên học sinh hoặc số trang để mở hồ sơ mới.
2. Các trang tiếp theo thuộc cùng phiếu khám chính cho đến khi biểu mẫu khám chính kết thúc. Không giả định số trang cố định cho mỗi học sinh.
3. Phiếu xét nghiệm và phụ lục của học sinh xuất hiện SAU khi phiếu khám chính kết thúc và TRƯỚC hồ sơ học sinh tiếp theo; chúng vẫn thuộc phạm vi hồ sơ học sinh trước đó nhưng phải phân loại là LAB/ATTACHMENT và tuyệt đối không đưa vào MAIN_EXAM.
4. Hồ sơ hiện tại kết thúc ngay trước trang bắt đầu phiếu khám chính của học sinh kế tiếp. Tiêu đề lặp lại là dấu hiệu mở hồ sơ mới.
5. Không coi trang LAB/ATTACHMENT là học sinh mới. Không chuyển xét nghiệm/phụ lục của học sinh trước sang học sinh tiếp theo.
6. Trang đầu PDF trước hồ sơ đầu tiên (nếu có bìa/tài liệu chung) được đưa vào preamble_pages; chỉ cho phép preamble_pages là đoạn liên tục bắt đầu từ trang 1.
7. Mỗi trang PDF phải được gắn chính xác một lần vào main_exam_pages hoặc excluded_pages của cùng một hồ sơ; không bỏ sót, không trùng, không gắn hai hồ sơ. Cho phép các trang của cùng một hồ sơ không liền nhau nếu bản scan bị đảo vị trí.
8. Trường main_exam_pages/excluded_pages là danh sách trang thực tế thuộc hồ sơ; start_page/end_page chỉ là min/max của các trang đã gắn; backend sẽ sắp xếp hồ sơ theo MAIN_EXAM đầu tiên.
9. main_exam_pages chỉ chứa trang phiếu khám chính; excluded_pages chứa toàn bộ LAB/ATTACHMENT trong phạm vi hồ sơ với type chính xác.
10. Không được tự suy đoán khi mơ hồ. Đưa số trang vào unknown_pages và status=REVIEW_REQUIRED để người dùng kiểm tra.
11. Mỗi hồ sơ phải có từ 1 đến 15 trang MAIN_EXAM. Nếu vượt 15 trang, đặt status=REVIEW_REQUIRED và giải thích; tuyệt đối không tự cắt hồ sơ.
12. segment_index bắt đầu từ 0, tăng liên tục theo thứ tự học sinh.

TRẢ VỀ DUY NHẤT JSON đúng schema. Không markdown, không giải thích bên ngoài JSON.`;
  }

  return `Bạn là hệ thống phân loại trang PDF hồ sơ khám sức khỏe NGƯỜI LỚN tại Việt Nam. Bạn chỉ phân loại loại trang và ranh giới hồ sơ; KHÔNG trích xuất thông tin cá nhân hoặc dữ liệu y tế.

PDF có chính xác ${totalPages} trang. Tất cả số trang trong JSON bắt đầu từ 1 theo thứ tự trang PDF gốc.

CÁC LOẠI TRANG:
- MAIN_EXAM: trang thuộc GIẤY KHÁM SỨC KHỎE chính của người lớn, gồm các trang biểu mẫu khám chính và trang kết luận của bác sĩ nằm trong chính bộ biểu mẫu đó.
- LAB: phiếu kết quả xét nghiệm và trang bảng chỉ số xét nghiệm/cận lâm sàng.
- ATTACHMENT: tài liệu đính kèm/phụ lục khác không phải giấy khám sức khỏe chính, ví dụ siêu âm, X-quang, điện tim, giấy tờ bổ sung.
- UNKNOWN: không thể xác định chắc chắn một trang thuộc loại nào.

QUY TẮC RANH GIỚI BẮT BUỘC:
1. Một hồ sơ bệnh nhân LUÔN bắt đầu bằng trang đầu tiên của một GIẤY KHÁM SỨC KHỎE chính mới (MAIN_EXAM). Chỉ một biểu mẫu khám chính mới mới được mở hồ sơ mới.
2. Các trang MAIN_EXAM tiếp theo thuộc cùng biểu mẫu khám chính cho đến khi kết thúc bộ biểu mẫu khám chính.
3. Mọi trang LAB hoặc ATTACHMENT xuất hiện sau bộ biểu mẫu khám chính của bệnh nhân B và trước trang MAIN_EXAM đầu tiên của bệnh nhân C vẫn thuộc hồ sơ B. Không được chuyển chúng sang bệnh nhân C.
4. Hồ sơ hiện tại chỉ kết thúc NGAY TRƯỚC trang MAIN_EXAM đầu tiên của bệnh nhân kế tiếp. Không dùng trang kết luận, chữ ký, dấu mộc hoặc số trang để mở hồ sơ mới.
5. Không được coi trang LAB/ATTACHMENT là bệnh nhân mới. Không được gộp/tách một hồ sơ chỉ vì số trang hoặc nội dung kết luận.
6. Những trang đầu PDF trước hồ sơ đầu tiên (bìa, trang trống, tài liệu chung không gắn với bệnh nhân đầu tiên) được đưa vào preamble_pages. Chỉ cho phép preamble_pages là đoạn liên tục bắt đầu từ trang 1.
7. Mỗi trang PDF phải được gắn chính xác một lần vào main_exam_pages hoặc excluded_pages của cùng một hồ sơ; không bỏ sót, không trùng, không gắn hai hồ sơ. Cho phép các trang của cùng một hồ sơ không liền nhau nếu bản scan bị đảo vị trí.
8. Trường main_exam_pages/excluded_pages là danh sách trang thực tế thuộc hồ sơ; start_page/end_page chỉ là min/max của các trang đã gắn; backend sẽ sắp xếp hồ sơ theo MAIN_EXAM đầu tiên.
9. main_exam_pages chỉ chứa các trang MAIN_EXAM. excluded_pages chứa tất cả trang LAB/ATTACHMENT trong phạm vi hồ sơ và mỗi phần tử có page cùng type chính xác là LAB hoặc ATTACHMENT.
10. Không được đưa LAB hoặc ATTACHMENT vào main_exam_pages. Không tự suy đoán khi mơ hồ; đưa số trang vào unknown_pages và status=REVIEW_REQUIRED.
11. Mỗi hồ sơ phải có từ 1 đến 15 trang MAIN_EXAM. Nếu có hơn 15 trang, vẫn báo đủ trong JSON nhưng status=REVIEW_REQUIRED và giải thích trong error; không tự cắt hồ sơ.
12. Không trích xuất tên, ngày sinh, CCCD, bệnh lý hoặc bất kỳ trường dữ liệu nào khác.
13. segment_index là số thứ tự hồ sơ, BẮT ĐẦU TỪ 0: hồ sơ đầu tiên = 0, hồ sơ thứ hai = 1, hồ sơ thứ ba = 2; tăng liên tục, không bỏ số, không trùng số.

TRẢ VỀ DUY NHẤT JSON đúng schema. Không markdown, không giải thích bên ngoài JSON. `;
}

export async function POST(request: Request) {
  // Endpoint không yêu cầu mật khẩu ứng dụng; PDF Blob vẫn được giữ ở chế độ private.
  const startedAt = Date.now();
  let blobPath = "";
  let geminiFileName = "";
  const apiKey = process.env.GEMINI_API_KEY_3;

  try {
    const body = await request.json();
    const incomingRequestBytes = Number(request.headers.get("content-length")) || new TextEncoder().encode(JSON.stringify(body)).byteLength;
    blobPath = String(body?.pathname || "");
    const totalPages = Number(body?.totalPages);
    const rawDocType = body?.docType ?? body?.selectedDocType ?? body?.documentType;
    const normalizedDocType = String(rawDocType ?? "")
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, "_");
    const isCccdMode = normalizedDocType === "CCCD";
    const normalizedDocTypeForClassification = isCccdMode ? "ADULT_18" : normalizedDocType;
    const docType = ["STUDENT", "STUDENT_18", "HOC_SINH", "HOCSINH"].includes(normalizedDocTypeForClassification)
      ? "STUDENT"
      : ["ADULT_18", "ADULT18", "ADULT", "NGUOI_LON", "NGUOILON"].includes(normalizedDocTypeForClassification)
        ? "ADULT_18"
        : null;
    if (!docType) return NextResponse.json({ error: "Không xác định được loại hồ sơ để phân loại." }, { status: 400 });
    if (!apiKey) {
      return NextResponse.json({ error: "Chưa cấu hình GEMINI_API_KEY_3 trên Vercel." }, { status: 500 });
    }
    if (!blobPath.startsWith("ksk-temp/") || !blobPath.toLowerCase().endsWith(".pdf")) {
      return NextResponse.json({ error: "Đường dẫn PDF tạm trên Blob không hợp lệ." }, { status: 400 });
    }
    if (!Number.isInteger(totalPages) || totalPages < 1 || totalPages > MAX_PDF_PAGES) {
      return NextResponse.json({ error: `Số trang PDF phải từ 1 đến ${MAX_PDF_PAGES}.` }, { status: 400 });
    }

    const blobResult = await get(blobPath, { access: "private", useCache: false });
    if (!blobResult || blobResult.statusCode !== 200) {
      return NextResponse.json({ error: "Không tìm thấy PDF trong Vercel Blob hoặc không có quyền đọc." }, { status: 404 });
    }
    const pdfBytes = new Uint8Array(await new Response(blobResult.stream).arrayBuffer());
    if (process.env.NODE_ENV !== "production") {
      console.info("[KSK Local Transfer] /api/classify Blob read", {
        classifyRequestBytes: incomingRequestBytes,
        privateBlobPdfBytes: pdfBytes.byteLength,
        totalPages
      });
    }
    if (pdfBytes.byteLength > MAX_PDF_BYTES) {
      return NextResponse.json({ error: `PDF nén còn ${(pdfBytes.byteLength / 1024 / 1024).toFixed(1)} MB, vượt giới hạn 50 MB Gemini.` }, { status: 413 });
    }
    if (pdfBytes.byteLength < 100) {
      return NextResponse.json({ error: "File PDF trên Blob rỗng hoặc không hợp lệ." }, { status: 400 });
    }

    const uploadStartedAt = Date.now();
    const geminiFile = await uploadPdfToGemini(pdfBytes, apiKey);
    geminiFileName = geminiFile.name;
    const geminiUploadMs = Date.now() - uploadStartedAt;
    await waitForGeminiFile(geminiFile.name, apiKey);

    const schema = {
      type: "OBJECT",
      properties: {
        status: { type: "STRING", enum: ["OK", "REVIEW_REQUIRED"] },
        total_pages: { type: "INTEGER" },
        preamble_pages: { type: "ARRAY", items: { type: "INTEGER" } },
        patients: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              segment_index: { type: "INTEGER" },
              start_page: { type: "INTEGER" },
              end_page: { type: "INTEGER" },
              main_exam_pages: { type: "ARRAY", items: { type: "INTEGER" } },
              excluded_pages: {
                type: "ARRAY",
                items: {
                  type: "OBJECT",
                  properties: {
                    page: { type: "INTEGER" },
                    type: { type: "STRING", enum: ["LAB", "ATTACHMENT"] }
                  },
                  required: ["page", "type"]
                }
              }
            },
            required: ["segment_index", "start_page", "end_page", "main_exam_pages", "excluded_pages"]
          }
        },
        unknown_pages: { type: "ARRAY", items: { type: "INTEGER" } },
        error: { type: "STRING" }
      },
      required: ["status", "total_pages", "preamble_pages", "patients", "unknown_pages", "error"]
    };

    const modelStartedAt = Date.now();
    let modelName = MODEL_NAME;
    let modelFallbackUsed = false;
    const requestBodyHolder = { value: "" };
    let modelResponse = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL_NAME}:generateContent`, {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json"
      },
      body: (requestBodyHolder.value = JSON.stringify({
        contents: [{
          parts: [
            { text: docType === "ADULT_18"
              ? `${buildClassificationPrompt(totalPages, docType)}

- BỔ SUNG NHẬN DIỆN PHÂN LOẠI:
- Phiếu MAIN_EXAM có cấu trúc trước khám sức khỏe người lớn, thường gồm thông tin hành chính, tiền sử, khám lâm sàng/chuyên khoa và kết luận của bác sĩ.
- Trang LAB thường có tiêu đề kết quả xét nghiệm, bảng chỉ số xét nghiệm/cận lâm sàng hoặc kết quả tham chiếu; không đưa vào main_exam_pages.
- Trang ATTACHMENT có thể là siêu âm, X-quang, điện tim hoặc giấy tờ bổ sung; không đưa vào main_exam_pages.
- Không dùng việc trang bị nghiêng, có dấu mộc, chữ ký hoặc chữ viết tay để tự gán sang hồ sơ khác.
- Khi không chắc chắn trang thuộc MAIN_EXAM, LAB hay ATTACHMENT, đưa trang vào unknown_pages và đặt REVIEW_REQUIRED thay vì đoán.`
              : buildClassificationPrompt(totalPages, docType) },
            { fileData: { mimeType: "application/pdf", fileUri: geminiFile.uri } }
          ]
        }],
        generationConfig: {
          temperature: 0,
          responseMimeType: "application/json",
          responseSchema: schema
        }
      }))
    });
    let modelData = await modelResponse.json();
    let geminiWaitMs = Date.now() - modelStartedAt;
    if (shouldFallbackKey3(modelResponse.status, modelData)) {
      console.warn("[KSK KEY3 Model Fallback] Primary model unavailable/high demand; switching model", {
        primaryModelName: MODEL_NAME,
        fallbackModelName: FALLBACK_MODEL_NAME,
        httpStatus: modelResponse.status,
        error: String(modelData?.error?.message || "").slice(0, 500)
      });
      modelName = FALLBACK_MODEL_NAME;
      modelFallbackUsed = true;
      const fallbackStartedAt = Date.now();
      modelResponse = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${FALLBACK_MODEL_NAME}:generateContent`, {
        method: "POST",
        headers: {
          "x-goog-api-key": apiKey,
          "Content-Type": "application/json"
        },
        body: requestBodyHolder.value
      });
      modelData = await modelResponse.json();
      geminiWaitMs += Date.now() - fallbackStartedAt;
    }
    if (!modelResponse.ok || modelData?.error) {
      throw new Error(`Gemini KEY 3 lỗi (${modelResponse.status}): ${modelData?.error?.message || "Không nhận được phản hồi."}`);
    }

    const resultText = modelData?.candidates?.[0]?.content?.parts?.map((part: any) => part.text || "").join("").trim();
    if (!resultText) throw new Error("Gemini KEY 3 không trả về JSON phân loại.");
    let raw: any;
    try {
      raw = JSON.parse(resultText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim());
    } catch {
      throw new Error("Gemini KEY 3 trả về JSON không đọc được; hệ thống dừng để tránh phân nhóm sai.");
    }

    const validation = validateClassification(raw, totalPages, {
      allowEmptyMainExamPages: isCccdMode
    });
    if (!validation.value) {
      return NextResponse.json({
        error: validation.error || "Kết quả KEY 3 không qua kiểm tra ranh giới.",
        unknownPages: Array.isArray(raw?.unknown_pages) ? raw.unknown_pages : []
      }, { status: 422 });
    }
    if (validation.error || validation.value.status !== "OK") {
      return NextResponse.json({
        error: validation.error || validation.value.error || "KEY 3 yêu cầu kiểm tra thủ công.",
        unknownPages: validation.value.unknown_pages,
        classification: validation.value
      }, { status: 422 });
    }

    const performance = {
      model: modelName,
      primaryModel: MODEL_NAME,
      modelFallbackUsed,
      pdfBytes: pdfBytes.byteLength,
      totalPages,
      patientCount: validation.value.patients.length,
      mainExamPages: validation.value.patients.reduce((sum, patient) => sum + patient.main_exam_pages.length, 0),
      excludedPages: validation.value.patients.reduce((sum, patient) => sum + patient.excluded_pages.length, 0),
      geminiUploadMs,
      geminiWaitMs,
      totalServerMs: Date.now() - startedAt
    };
    console.info("[KSK Performance] KEY3 classification", performance);
    const responseBody = { classification: validation.value, performance };
    if (process.env.NODE_ENV !== "production") {
      console.info("[KSK Local Transfer] /api/classify response", {
        responseBytes: new TextEncoder().encode(JSON.stringify(responseBody)).byteLength,
        patientCount: validation.value.patients.length
      });
    }
    return NextResponse.json(responseBody);
  } catch (error: any) {
    console.error("[KSK KEY3 Error]", error?.message || error);
    return NextResponse.json({ error: error?.message || "Lỗi phân loại PDF bằng KEY 3." }, { status: 500 });
  } finally {
    if (geminiFileName && apiKey) {
      await fetch(`https://generativelanguage.googleapis.com/v1beta/${geminiFileName}`, {
        method: "DELETE",
        headers: { "x-goog-api-key": apiKey }
      }).catch(() => undefined);
    }
    if (blobPath.startsWith("ksk-temp/")) {
      await del(blobPath).catch(error => {
        console.warn("[KSK Blob] Không xóa được PDF tạm:", error);
      });
    }
  }
}
