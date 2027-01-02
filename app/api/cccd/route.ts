import { NextResponse } from "next/server";

export const maxDuration = 120;

const MODEL_CONFIG = [
  { id: "M1", key: "GEMINI_API_KEY_1", model: "gemini-3.1-flash-lite" },
  { id: "M2", key: "GEMINI_API_KEY_2", model: "gemini-3.5-flash-lite" }
] as const;

async function extractWithModel(model: typeof MODEL_CONFIG[number], records: any[]) {
  const apiKey = process.env[model.key];
  if (!apiKey) return { available: false, error: `Chưa cấu hình ${model.key}.`, records: [] };
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model.model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(25_000),
    body: JSON.stringify({
      contents: [{ parts: [
        { text: `Chỉ trích xuất HỌ VÀ TÊN, SỐ CCCD, NGÀY CẤP, NƠI CẤP từ các ảnh phiếu khám được đánh số theo segment_index. Không đọc/trả về trường nào khác, không suy đoán. Nếu không thấy rõ, để chuỗi rỗng. Trả JSON object có khóa records; mỗi phần tử gồm segment_index, hoTen, soCCCD, ngayCap, noiCap.` },
        ...records.flatMap(record => [
          { text: `segment_index=${record.segment_index}` },
          { inlineData: { mimeType: "image/jpeg", data: String(record.base64).split(",")[1] } }
        ])
      ] }],
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: { records: { type: "ARRAY", items: { type: "OBJECT", properties: {
            segment_index: { type: "INTEGER" }, hoTen: { type: "STRING" }, soCCCD: { type: "STRING" }, ngayCap: { type: "STRING" }, noiCap: { type: "STRING" }
          }, required: ["segment_index", "hoTen", "soCCCD", "ngayCap", "noiCap"] } } },
          required: ["records"]
        }
      }
    })
  });
  const data = await response.json();
  if (!response.ok) return { available: false, error: String(data?.error?.message || `Gemini HTTP ${response.status}`).slice(0, 350), records: [] };
  const text = data?.candidates?.[0]?.content?.parts?.map((part: any) => part.text || "").join("");
  if (!text) return { available: false, error: "Model không trả dữ liệu CCCD.", records: [] };
  const parsed = JSON.parse(text);
  const normalizeIssuePlace = (value: unknown) => {
    const raw = String(value ?? "").trim();
    if (!raw) return "";
    const normalized = raw.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLocaleLowerCase("vi-VN").replace(/[^a-z0-9]+/g, " ").trim();
    return /\bbo cong an\b/.test(normalized) ? "Bộ Công An" : "Cục trưởng Cục CS QLHC về TTXH";
  };
  const extractedRecords = Array.isArray(parsed.records) ? parsed.records.map((record: any) => ({
    ...record,
    noiCap: normalizeIssuePlace(record?.noiCap)
  })) : [];
  return { available: true, model: model.model, records: extractedRecords };
}

export async function POST(request: Request) {
  try {
    const contentType = request.headers.get("content-type") || "";
    let records: any[];
    if (contentType.includes("multipart/form-data")) {
      const form = await request.formData();
      const metadataText = String(form.get("metadata") || "{}");
      const metadata = JSON.parse(metadataText);
      const metadataRecords = metadata?.records;
      if (!Array.isArray(metadataRecords)) throw new Error("Metadata CCCD không hợp lệ.");
      records = [];
      for (const item of metadataRecords) {
        const segmentIndex = Number(item?.segment_index);
        const image = form.get(`image_${segmentIndex}`);
        if (!(image instanceof Blob)) throw new Error(`Thiếu ảnh CCCD của hồ sơ ${segmentIndex + 1}.`);
        const bytes = new Uint8Array(await image.arrayBuffer());
        let binary = "";
        const chunkSize = 0x8000;
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
        }
        records.push({ segment_index: segmentIndex, base64: `data:${image.type || "image/jpeg"};base64,${btoa(binary)}` });
      }
    } else {
      const body = await request.json();
      records = body?.records;
    }
    if (!Array.isArray(records) || records.length < 1 || records.length > 15 || records.some((item: any) => !Number.isInteger(item?.segment_index) || typeof item?.base64 !== "string" || !item.base64.includes(","))) {
      return NextResponse.json({ error: "Lô CCCD không hợp lệ; cần 1–15 ảnh trang đã phân loại." }, { status: 400 });
    }
    const [m1, m2] = await Promise.all(MODEL_CONFIG.map(model => extractWithModel(model, records).catch((error: any) => ({ available: false, error: String(error?.message || error).slice(0, 350), records: [] }))));
    return NextResponse.json({ m1, m2 });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || "Không thể trích xuất CCCD." }, { status: 500 });
  }
}
