import { NextResponse } from "next/server";
import { POST as extractSingleModel } from "../extract/route";

// Giữ cùng giới hạn thời gian với endpoint trích xuất đơn model.
export const maxDuration = 300;

/**
 * Nhận một request chứa ảnh base64 rồi chạy hai model trong cùng invocation.
 * Không gọi qua HTTP nội bộ: body lớn chỉ đi từ browser vào Vercel một lần.
 * Hai model chạy đồng thời để giữ thời gian xử lý thấp nhất; body lớn vẫn chỉ
 * đi từ browser vào Vercel một lần.
 */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const payload = await request.json();
    const requestBody = (modelId: "MODEL_1" | "MODEL_2") =>
      new Request(request.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, modelId })
      });

    const [model1Response, model2Response] = await Promise.all([
      extractSingleModel(requestBody("MODEL_1")),
      extractSingleModel(requestBody("MODEL_2"))
    ]);

    const [model1, model2] = await Promise.all([
      model1Response.json(),
      model2Response.json()
    ]);

    if (!model1Response.ok || !model2Response.ok) {
      const failedModel = !model1Response.ok ? "MODEL_1" : "MODEL_2";
      const failedResponse = !model1Response.ok ? model1Response : model2Response;
      const failedResult = !model1Response.ok ? model1 : model2;
      return NextResponse.json(
        {
          error: `${failedModel} không xử lý được batch ảnh: ${failedResult?.error || "Lỗi không xác định"}`,
          model1,
          model2,
          failedModel,
          detail: failedResult?.error || "Lỗi không xác định",
          upstreamStatus: failedResponse.status
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      model1,
      model2,
      performance: {
        model1: model1?.performance || null,
        model2: model2?.performance || null
      }
    });
  } catch (error: any) {
    return NextResponse.json(
      { error: error?.message || "Không thể chạy đồng thời MODEL_1 và MODEL_2." },
      { status: 500 }
    );
  }
}
