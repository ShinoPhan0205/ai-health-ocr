interface Env {
  GEMINI_API_KEY_1?: string;
  GEMINI_API_KEY_2?: string;
  GEMINI_API_KEY_3?: string;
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
    body: JSON.stringify({ file: { display_name: `ksk-worker-${Date.now()}` } })
  });
  if (!startResponse.ok) {
    throw new Error(`Gemini Files API start lỗi ${startResponse.status}: ${(await startResponse.text()).slice(0, 500)}`);
  }

  const uploadUrl = startResponse.headers.get("x-goog-upload-url");
  if (!uploadUrl) throw new Error("Gemini không trả về URL upload tiếp tục.");

  const finalizeResponse = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
      "Content-Type": "application/pdf"
    },
    body: pdfBytes
  });
  const data = await finalizeResponse.json<{
    file?: { name?: string; uri?: string };
    error?: { message?: string };
  }>();
  if (!finalizeResponse.ok || !data.file?.name || !data.file.uri) {
    throw new Error(`Gemini Files API finalize lỗi ${finalizeResponse.status}: ${data.error?.message || "không có file URI"}`);
  }
  return { name: data.file.name, uri: data.file.uri };
}

async function waitForGeminiFile(fileName: string, apiKey: string): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/${fileName}`, {
      headers: { "x-goog-api-key": apiKey }
    });
    const data = await response.json<{ state?: string; error?: { message?: string } }>();
    if (!response.ok) {
      throw new Error(`Không kiểm tra được trạng thái file Gemini (${response.status}): ${data.error?.message || "unknown error"}`);
    }
    if (data.state === "ACTIVE") return;
    if (data.state === "FAILED") throw new Error("Gemini không xử lý được PDF đã upload.");
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  throw new Error("Gemini chưa đưa PDF về trạng thái ACTIVE trong thời gian cho phép.");
}

function validateBasicClassification(value: any, totalPages: number): string | null {
  if (!value || typeof value !== "object") return "Kết quả phân loại không phải JSON object.";
  if (Number(value.total_pages) !== totalPages) {
    return `Tổng số trang AI trả về là ${value.total_pages}, nhưng PDF có ${totalPages} trang.`;
  }
  if (!Array.isArray(value.patients) || value.patients.length === 0) {
    return "Kết quả không có hồ sơ nào.";
  }

  const assignedPages = new Set<number>();
  for (const [index, patient] of value.patients.entries()) {
    const mainPages = Array.isArray(patient?.main_exam_pages) ? patient.main_exam_pages : [];
    if (mainPages.length === 0) return `Hồ sơ ${index + 1} không có main_exam_pages.`;
    const excludedPages = Array.isArray(patient?.excluded_pages) ? patient.excluded_pages : [];
    const pages = [
      ...mainPages.map(Number),
      ...excludedPages.map((item: any) => Number(item?.page))
    ];
    for (const page of pages) {
      if (!Number.isInteger(page) || page < 1 || page > totalPages) {
        return `Hồ sơ ${index + 1} có trang ${page} nằm ngoài PDF.`;
      }
      if (assignedPages.has(page)) {
        return `Trang ${page} bị gán cho nhiều hồ sơ.`;
      }
      assignedPages.add(page);
    }
  }
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

const adultExtractionFields = `
MA_CSKCB MA_GTIN_CSKCB NGAY_VAO HO_TEN GIOI_TINH NGAY_SINH MA_DAN_TOC SO_CCCD NGAYCAP_CCCD NOICAP_CCCD
DIA_CHI NOI_LAM_VIEC_HOC_TAP DIEN_THOAI NHOM_MAU CHIEU_CAO CAN_NANG CHI_SO_BMI MACH HUYET_AP KHAM_THE_LUC_PL
NOI_KHOA_TUAN_HOAN NOI_KHOA_TUAN_HOAN_PL NOI_KHOA_HO_HAP NOI_KHOA_HO_HAP_PL NOI_KHOA_TIEU_HOA NOI_KHOA_TIEU_HOA_PL
NOI_KHOA_THAN_TN_SD NOI_KHOA_THAN_TIETNIEU_PL NOI_KHOA_NOI_TIET NOI_KHOA_NOI_TIET_PL NOI_KHOA_CO_XUONG_KHOP NOI_KHOA_CO_XUONG_KHOP_PL
NOI_KHOA_THAN_KINH NOI_KHOA_THAN_KINH_PL NOI_KHOA_TAM_THAN NOI_KHOA_TAM_THAN_PL KET_QUA_KHAM_NGOAI_KHOA KHAM_NGOAI_KHOA_PL
KET_QUA_KHAM_DA_LIEU KHAM_DA_LIEU_PL KHONG_KINH_MAT_PHAI KHONG_KINH_MAT_TRAI CO_KINH_MAT_PHAI CO_KINH_MAT_TRAI
BENH_KHAC_MAT KHAM_MAT_PL TAI_TRAI_NOI_THUONG TAI_PHAI_NOI_THUONG TAI_TRAI_NOI_THAM TAI_PHAI_NOI_THAM
BENH_KHAC_TAI_MUI_HONG KHAM_TAI_MUI_HONG_PL HAM_TREN HAM_DUOI BENH_KHAC_RANG_HAM_MAT KHAM_RANG_HAM_MAT_PL
PHAN_LOAI_SK KET_LUAN_BENH CAC_BENH_TAT_NEU_CO TSGD_MAC_BENH TSGD_MA_BENH TSBT_BENH_TRONG_5_NAM_QUA TSBT_BENH_THAN_KINH
TSBT_BENH_MAT TSBT_BENH_TAI TSBT_BENH_TIM TSBT_PHAU_THUAT_TIM TSBT_TANG_HUYET_AP TSBT_KHO_THO TSBT_BENH_PHOI
TSBT_BENH_THAN TSBT_NGHIEN_RUOU TSBT_DAI_THAO_DUONG TSBT_BENH_TAM_THAN TSBT_MAT_Y_THUC TSBT_NGAT TSBT_BENH_TIEU_HOA
TSBT_ROI_LOAN_GIAC_NGU TSBT_TAI_BIEN TSBT_BENH_COT_SONG TSBT_RUOU_THUONG_XUYEN TSBT_MA_TUY TSBT_BENH_KHAC TSBT_MA_BENH_KHAC
TSBT_DANG_DIEU_TRI_BENH TSBT_MA_BENH TSBT_TEN_THUOC_LIEU_LUONG TSBT_THAI_SAN TSBT_MA_BENH_THAI_SAN TSBT_TEN_THUOC_THAI_SAN
KET_QUA_KHAM_SAN_PHU_KHOA KHAM_SAN_PHU_KHOA_PL
`.trim().split(/\s+/);

const studentExtractionFields = `
SO_KHAM_BENH idNumber fullName gender dateOfBirth age ethnicity idIssueDate idIssuePlace phone
province ward addressDetail bloodGroup schoolCode height weight bmi pulse bloodPressure
visionRightWithoutGlasses visionLeftWithoutGlasses visionRightWithGlasses visionLeftWithGlasses eyeOtherDiseases
entOtherDiseases hearingLeftNormalSpeech hearingRightNormalSpeech hearingLeftWhisperedSpeech hearingRightWhisperedSpeech
upperJawExamination lowerJawExamination dentalOtherDiseases prolongedSadnessAnxietyInsomniaNote
abnormalBehaviorSelfHarmRiskNote KET_LUAN_CHUNG MEDICAL_HISTORY_NOTE referToFacilityDetail
`.trim().split(/\s+/);

const extractionFields = Array.from(new Set([...adultExtractionFields, ...studentExtractionFields]));

function fieldsForDocType(docType: string): string[] {
  return docType === "STUDENT" ? studentExtractionFields : adultExtractionFields;
}

function buildExtractionSchema(docType = "ADULT_18") {
  const fields = fieldsForDocType(docType);
  return {
    type: "ARRAY",
    items: {
      type: "OBJECT",
      properties: {
        segment_index: { type: "INTEGER" },
        page_start: { type: "INTEGER" },
        page_end: { type: "INTEGER" },
        ...Object.fromEntries(fields.map(field => [field, { type: "STRING" }]))
      },
      required: ["segment_index", "page_start", "page_end", docType === "STUDENT" ? "fullName" : "HO_TEN"]
    }
  };
}

function normalizeCccdIssuePlace(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const normalized = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLocaleLowerCase("vi-VN")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return /\bbo cong an\b/.test(normalized)
    ? "Bộ Công An"
    : "Cục trưởng Cục CS QLHC về TTXH";
}

function normalizeCccdRecord(value: any): any {
  return {
    segment_index: Number(value?.segment_index),
    hoTen: String(value?.hoTen ?? "").trim(),
    soCCCD: String(value?.soCCCD ?? "").trim(),
    ngayCap: String(value?.ngayCap ?? "").trim(),
    noiCap: normalizeCccdIssuePlace(value?.noiCap)
  };
}

function normalizeCccdRecords(rawRecords: unknown[], expectedRecords: any[]): any[] {
  const expected = new Set(expectedRecords.map(record => Number(record?.segment_index)));
  const seen = new Set<number>();
  return (Array.isArray(rawRecords) ? rawRecords : [])
    .map(normalizeCccdRecord)
    .filter(record => Number.isInteger(record.segment_index) && expected.has(record.segment_index) && !seen.has(record.segment_index))
    .map(record => {
      seen.add(record.segment_index);
      return record;
    })
    .sort((left, right) => left.segment_index - right.segment_index);
}

function normalizeClassification(value: unknown): string {
  const raw = String(value ?? "").trim().toUpperCase().replace(/\s+/g, "");
  if (["1", "I", "|"].includes(raw)) return "1";
  if (["2", "II", "11", "||"].includes(raw)) return "2";
  if (["3", "III", "111", "|||"].includes(raw)) return "3";
  if (["4", "IV", "1V", "14"].includes(raw)) return "4";
  if (["5", "V", "15"].includes(raw)) return "5";
  return String(value ?? "").trim();
}

function normalizeForRules(value: unknown): string {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isClearlyNormal(value: unknown): boolean {
  let text = normalizeForRules(value);
  if (!text || text.includes("khong binh thuong")) return false;
  const normalPhrases = [
    "hien tai chua phat hien bat thuong",
    "chua phat hien bat thuong",
    "khong phat hien bat thuong",
    "khong ghi nhan bat thuong",
    "khong co bat thuong",
    "khong thay bat thuong",
    "hien tai binh thuong",
    "binh thuong",
    "bt"
  ];
  for (const phrase of normalPhrases) {
    text = text.replace(new RegExp(`\\b${phrase.replace(/ /g, "\\s+")}\\b`, "g"), " ");
  }
  text = text
    .replace(/\b(hien tai|tai thoi diem kham|ket luan|dau moc|va|hoac|khong co gi khac)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length === 0;
}

function isNegativeOnly(value: unknown): boolean {
  const text = normalizeForRules(value);
  if (!text || text.includes("khong binh thuong")) return false;
  return /^(khong|chua|khong co|khong thay|khong ghi nhan|khong phat hien)(\s|$)/.test(text);
}

function isExplicitlyMaleGender(value: unknown): boolean {
  const normalized = normalizeForRules(value).toUpperCase();
  const tokens = new Set(normalized.split(/\s+/).filter(Boolean));
  return tokens.has("NAM") && !tokens.has("NU");
}

const maleOnlySuppressFields = new Set([
  "TSBT_THAI_SAN",
  "TSBT_MA_BENH_THAI_SAN",
  "TSBT_TEN_THUOC_THAI_SAN",
  "KET_QUA_KHAM_SAN_PHU_KHOA",
  "KHAM_SAN_PHU_KHOA_PL"
]);

const historyNoDefaults = [
  "TSGD_MAC_BENH", "TSBT_BENH_TRONG_5_NAM_QUA", "TSBT_BENH_THAN_KINH",
  "TSBT_BENH_MAT", "TSBT_BENH_TAI", "TSBT_BENH_TIM", "TSBT_PHAU_THUAT_TIM",
  "TSBT_TANG_HUYET_AP", "TSBT_KHO_THO", "TSBT_BENH_PHOI", "TSBT_BENH_THAN",
  "TSBT_NGHIEN_RUOU", "TSBT_DAI_THAO_DUONG", "TSBT_BENH_TAM_THAN",
  "TSBT_MAT_Y_THUC", "TSBT_NGAT", "TSBT_BENH_TIEU_HOA", "TSBT_ROI_LOAN_GIAC_NGU",
  "TSBT_TAI_BIEN", "TSBT_BENH_COT_SONG", "TSBT_RUOU_THUONG_XUYEN", "TSBT_MA_TUY",
  "TSBT_BENH_KHAC", "TSBT_DANG_DIEU_TRI_BENH", "TSBT_THAI_SAN"
];

const clinicalPairs: Array<[string, string]> = [
  ["NOI_KHOA_TUAN_HOAN", "NOI_KHOA_TUAN_HOAN_PL"],
  ["NOI_KHOA_HO_HAP", "NOI_KHOA_HO_HAP_PL"],
  ["NOI_KHOA_TIEU_HOA", "NOI_KHOA_TIEU_HOA_PL"],
  ["NOI_KHOA_THAN_TN_SD", "NOI_KHOA_THAN_TIETNIEU_PL"],
  ["NOI_KHOA_NOI_TIET", "NOI_KHOA_NOI_TIET_PL"],
  ["NOI_KHOA_CO_XUONG_KHOP", "NOI_KHOA_CO_XUONG_KHOP_PL"],
  ["NOI_KHOA_THAN_KINH", "NOI_KHOA_THAN_KINH_PL"],
  ["NOI_KHOA_TAM_THAN", "NOI_KHOA_TAM_THAN_PL"],
  ["KET_QUA_KHAM_NGOAI_KHOA", "KHAM_NGOAI_KHOA_PL"],
  ["KET_QUA_KHAM_DA_LIEU", "KHAM_DA_LIEU_PL"],
  ["KET_QUA_KHAM_SAN_PHU_KHOA", "KHAM_SAN_PHU_KHOA_PL"],
  ["BENH_KHAC_MAT", "KHAM_MAT_PL"],
  ["BENH_KHAC_TAI_MUI_HONG", "KHAM_TAI_MUI_HONG_PL"]
];

const blankDefaultsToNormal = new Set([
  "NOI_KHOA_TUAN_HOAN", "NOI_KHOA_HO_HAP", "NOI_KHOA_TIEU_HOA",
  "NOI_KHOA_THAN_TN_SD", "NOI_KHOA_NOI_TIET", "NOI_KHOA_CO_XUONG_KHOP",
  "NOI_KHOA_THAN_KINH", "NOI_KHOA_TAM_THAN", "KET_QUA_KHAM_NGOAI_KHOA",
  "KET_QUA_KHAM_DA_LIEU"
]);

const studentNormalTextExclusions = new Set([
  "SO_KHAM_BENH", "idNumber", "fullName", "gender", "dateOfBirth", "age", "ethnicity",
  "idIssueDate", "idIssuePlace", "phone", "province", "ward", "addressDetail", "bloodGroup",
  "schoolCode", "height", "weight", "bmi", "pulse", "bloodPressure"
]);

function normalizeStudentHealthText(field: string, value: unknown): string {
  const text = String(value ?? "").trim();
  if (!text || studentNormalTextExclusions.has(field)) return text;
  const normalized = normalizeForRules(text).toUpperCase();
  if (normalized === "BT" || normalized.includes("HIEN TAI CHUA PHAT HIEN BAT THUONG")) {
    return "Bình thường";
  }
  return text.replace(/hiện tại chưa phát hiện bất thường/gi, "Bình thường");
}

function parseStudentMetric(value: unknown): number | null {
  const match = String(value ?? "").replace(/,/g, ".").match(/\d+(?:\.\d+)?/);
  const parsed = match ? Number(match[0]) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function isPregnancyBmiValue(value: unknown): boolean {
  const normalized = normalizeForRules(value);
  return /\bco thai\b/.test(normalized) || /\bthai\s*\d+\s*tuan\b/.test(normalized);
}

function normalizeStudentBodyMetrics(patient: Record<string, unknown>): void {
  const bmiText = String(patient.bmi ?? "").trim();
  if (isPregnancyBmiValue(bmiText)) return;

  let height = parseStudentMetric(patient.height);
  let weight = parseStudentMetric(patient.weight);
  let bmi = parseStudentMetric(patient.bmi);
  if (height !== null && height < 3) height *= 100;

  const availableValues = [height, weight, bmi].filter(value => value !== null).length;
  if (availableValues < 2 || availableValues === 3) return;

  if (height !== null && weight !== null && bmi === null) {
    bmi = weight / ((height / 100) ** 2);
  } else if (height !== null && bmi !== null && weight === null) {
    weight = bmi * ((height / 100) ** 2);
  } else if (weight !== null && bmi !== null && height === null) {
    height = Math.sqrt(weight / bmi) * 100;
  } else {
    return;
  }

  const round = (value: number | null) => value === null ? "" : String(Math.round(value * 10) / 10);
  if (height !== null) patient.height = round(height);
  if (weight !== null) patient.weight = round(weight);
  if (bmi !== null) patient.bmi = round(bmi);
}

function extractToothCodes(value: unknown): string[] {
  const text = String(value ?? "");
  const codeMatches = Array.from(text.matchAll(/\bR\s*([1-4][1-8])\b/gi), match => match[1]);
  const spelledMatches = Array.from(text.matchAll(/\brăng\s*([1-4][1-8])\b/gi), match => match[1]);
  return Array.from(new Set([...codeMatches, ...spelledMatches]));
}

function canonicalizeDentalText(value: unknown): string {
  return String(value ?? "").trim()
    .replace(/\brăng\s*R\s*([1-4][1-8])\b/gi, "răng $1")
    .replace(/\bR\s*([1-4][1-8])\b/gi, "răng $1")
    .replace(/\brăng\s+răng\s+/gi, "răng ")
    .replace(/,[\t ]*/g, ", ");
}

function normalizeObstetricText(value: unknown): string {
  let text = String(value ?? "");
  const vaginalPattern = /(?:\bST\b|\bsinh\s+thường|\bđẻ\s+thường)(?:\s*(?:lần\s*)?(\d{1,2}))?(?:\s*lần)?/gi;
  text = text.replace(vaginalPattern, (_match, count) => `Sinh thường${count ? ` ${count} lần` : ""}`);

  const cesareanPattern = /(?:\bSM\b|\bsinh\s+mổ|\bmổ\s*(?:lấy\s*thai|đẻ)?|\bđẻ\s*mổ)(?:\s*(?:(?:lần|năm)\s*)?(\d{1,4}))?(?:\s*lần)?/gi;
  const cesareanMatches = Array.from(text.matchAll(cesareanPattern));
  if (cesareanMatches.length) {
    const explicitCounts = cesareanMatches.map(match => match[1] ? Number(match[1]) : null)
      .filter((count): count is number => count !== null && count > 0 && count < 100);
    const years = cesareanMatches.map(match => match[1] ? Number(match[1]) : null)
      .filter((year): year is number => year !== null && year >= 1900 && year <= 2100);
    const count = years.length ? new Set(years).size : explicitCounts.length ? Math.max(...explicitCounts) : cesareanMatches.length;
    text = text.replace(cesareanPattern, " ")
      .replace(/\s*[,;]\s*/g, "; ")
      .replace(/^[\s;,]+|[\s;,]+$/g, "");
    text = [text, `Mổ lấy thai ${count} lần`].filter(Boolean).join("; ");
  }
  return text.replace(/\s*[,;]\s*/g, "; ").trim();
}

function normalizeSafeFields(patient: Record<string, unknown>, docType: string): Record<string, unknown> {
  const normalized = { ...patient };
  if (normalized.NOICAP_CCCD) {
    normalized.NOICAP_CCCD = normalizeCccdIssuePlace(normalized.NOICAP_CCCD);
  }
  for (const field of fieldsForDocType(docType)) {
    if (field.endsWith("_PL") || field === "PHAN_LOAI_SK") {
      normalized[field] = normalizeClassification(normalized[field]);
    }
  }

  if (docType === "STUDENT") {
    for (const field of studentExtractionFields) {
      normalized[field] = normalizeStudentHealthText(field, normalized[field]);
    }
    normalizeStudentBodyMetrics(normalized);
    return normalized;
  }
  if (docType !== "ADULT_18") return normalized;

  if (isExplicitlyMaleGender(normalized.GIOI_TINH)) {
    for (const field of maleOnlySuppressFields) normalized[field] = "";
  }

  normalized.TAI_PHAI_NOI_THUONG = "5";
  normalized.TAI_TRAI_NOI_THUONG = "5";
  normalized.TAI_PHAI_NOI_THAM = "0.5";
  normalized.TAI_TRAI_NOI_THAM = "0.5";

  for (const field of ["HAM_TREN", "HAM_DUOI", "BENH_KHAC_RANG_HAM_MAT"]) {
    normalized[field] = canonicalizeDentalText(normalized[field]);
  }
  for (const field of ["TSBT_THAI_SAN", "KET_QUA_KHAM_SAN_PHU_KHOA"]) {
    normalized[field] = normalizeObstetricText(normalized[field]);
  }

  const eyeFinding = String(normalized.BENH_KHAC_MAT ?? "").trim();
  if (extractToothCodes(eyeFinding).length) {
    const eyeChunks = eyeFinding.split(/[;\n]+/).map(part => part.trim()).filter(Boolean);
    const dentalChunks = eyeChunks
      .filter(part => extractToothCodes(part).length > 0)
      .map(part => canonicalizeDentalText(part).replace(/^mắt(?=\s+răng\b)/i, "Mất"));
    normalized.BENH_KHAC_MAT = eyeChunks.filter(part => extractToothCodes(part).length === 0).join("; ");
    normalized.BENH_KHAC_RANG_HAM_MAT = canonicalizeDentalText(
      [String(normalized.BENH_KHAC_RANG_HAM_MAT ?? "").trim(), ...dentalChunks].filter(Boolean).join("; ")
    );
  }

  for (const field of historyNoDefaults) {
    if (!String(normalized[field] ?? "").trim()) normalized[field] = "Không";
  }

  for (const [descriptionField, classificationField] of clinicalPairs) {
    const description = normalized[descriptionField];
    const descriptionText = normalizeForRules(description);
    const existingClass = normalizeClassification(normalized[classificationField]);
    if (!descriptionText && blankDefaultsToNormal.has(descriptionField)) {
      normalized[descriptionField] = "Bình thường";
      normalized[classificationField] = "1";
    } else if (isClearlyNormal(description)) {
      normalized[classificationField] = "1";
    } else if (existingClass) {
      normalized[classificationField] = existingClass;
    } else if (descriptionText) {
      normalized[classificationField] = "";
    }
  }

  const dentalDescriptions = ["HAM_TREN", "HAM_DUOI", "BENH_KHAC_RANG_HAM_MAT"]
    .map(field => String(normalized[field] ?? "").trim()).filter(Boolean);
  const dentalHasAbnormalFinding = dentalDescriptions.some(value => !isClearlyNormal(value) && !isNegativeOnly(value));
  const dentalClass = normalizeClassification(normalized.KHAM_RANG_HAM_MAT_PL);
  if (dentalHasAbnormalFinding) normalized.KHAM_RANG_HAM_MAT_PL = dentalClass;
  else if (dentalDescriptions.some(value => isClearlyNormal(value))) normalized.KHAM_RANG_HAM_MAT_PL = "1";
  else if (dentalClass) normalized.KHAM_RANG_HAM_MAT_PL = dentalClass;

  if (!String(normalized.KHAM_THE_LUC_PL ?? "").trim()) normalized.KHAM_THE_LUC_PL = "1";

  const abnormalFindingFields = [
    "NOI_KHOA_TUAN_HOAN", "NOI_KHOA_HO_HAP", "NOI_KHOA_TIEU_HOA", "NOI_KHOA_THAN_TN_SD",
    "NOI_KHOA_NOI_TIET", "NOI_KHOA_CO_XUONG_KHOP", "NOI_KHOA_THAN_KINH", "NOI_KHOA_TAM_THAN",
    "KET_QUA_KHAM_NGOAI_KHOA", "KET_QUA_KHAM_DA_LIEU", "BENH_KHAC_MAT", "BENH_KHAC_TAI_MUI_HONG",
    "HAM_TREN", "HAM_DUOI", "BENH_KHAC_RANG_HAM_MAT", "KET_QUA_KHAM_SAN_PHU_KHOA", "CAC_BENH_TAT_NEU_CO"
  ];
  const hasSpecificFinding = abnormalFindingFields.some(field => {
    const value = String(normalized[field] ?? "").trim();
    return Boolean(value) && !isClearlyNormal(value) && !isNegativeOnly(value);
  });
  if (isClearlyNormal(normalized.KET_LUAN_BENH) && !hasSpecificFinding) normalized.PHAN_LOAI_SK = "1";
  else if (String(normalized.PHAN_LOAI_SK ?? "").trim()) normalized.PHAN_LOAI_SK = normalizeClassification(normalized.PHAN_LOAI_SK);
  else normalized.PHAN_LOAI_SK = "";

  return normalized;
}

function normalizeExtractedPatients(rawPatients: unknown[], ranges: any[], docType: string): any[] {
  const fields = fieldsForDocType(docType);
  const rangeBySegment = new Map<number, any>();
  for (const range of Array.isArray(ranges) ? ranges : []) {
    const segment = Number(range?.segment_index);
    if (!Number.isInteger(segment) || rangeBySegment.has(segment)) continue;
    rangeBySegment.set(segment, range);
  }

  const normalized: any[] = [];
  const seenSegments = new Set<number>();
  for (const raw of Array.isArray(rawPatients) ? rawPatients : []) {
    if (!raw || typeof raw !== "object") continue;
    const source = raw as Record<string, unknown>;
    const segment = Number(source.segment_index);
    if (!Number.isInteger(segment) || seenSegments.has(segment)) continue;

    const range = rangeBySegment.get(segment);
    const patient: Record<string, unknown> = {
      segment_index: segment,
      page_start: Number.isInteger(Number(range?.page_start)) ? Number(range.page_start) : Number(source.page_start),
      page_end: Number.isInteger(Number(range?.page_end)) ? Number(range.page_end) : Number(source.page_end)
    };

    for (const field of fields) {
      const value = source[field];
      patient[field] = value === undefined || value === null ? "" : String(value).trim();
    }
    normalized.push(normalizeSafeFields(patient, docType));
    seenSegments.add(segment);
  }

  return normalized.sort((left, right) => Number(left.segment_index) - Number(right.segment_index));
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  headers.set("Access-Control-Max-Age", "86400");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

async function handleRequest(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/__health/secrets" && request.method === "GET") {
      return Response.json({
        ok: true,
        configured: {
          model1: Boolean(env.GEMINI_API_KEY_1),
          model2: Boolean(env.GEMINI_API_KEY_2),
          key3: Boolean(env.GEMINI_API_KEY_3)
        }
      }, {
        headers: { "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/__health/gemini" && request.method === "GET") {
      const keyName = url.searchParams.get("key") || "model1";
      const keyConfig = {
        model1: { key: env.GEMINI_API_KEY_1, model: "gemini-3.1-flash-lite" },
        model2: { key: env.GEMINI_API_KEY_2, model: "gemini-3.5-flash-lite" },
        key3: { key: env.GEMINI_API_KEY_3, model: "gemini-3.5-flash-lite" }
      }[keyName as "model1" | "model2" | "key3"];

      if (!keyConfig) {
        return Response.json({ ok: false, error: "key phải là model1, model2 hoặc key3" }, { status: 400 });
      }
      if (!keyConfig.key) {
        return Response.json({ ok: false, key: keyName, error: "Secret chưa được cấu hình" }, { status: 503 });
      }

      try {
        const geminiResponse = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${keyConfig.model}:generateContent`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": keyConfig.key
            },
            body: JSON.stringify({
              contents: [{ parts: [{ text: "Reply with exactly: OK" }] }],
              generationConfig: { maxOutputTokens: 16, temperature: 0 }
            })
          }
        );
        const body = await geminiResponse.json<{
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          error?: { code?: number; message?: string; status?: string };
        }>();

        return Response.json({
          ok: geminiResponse.ok,
          key: keyName,
          model: keyConfig.model,
          status: geminiResponse.status,
          reply: body.candidates?.[0]?.content?.parts?.[0]?.text || null,
          error: body.error || null
        }, {
          status: geminiResponse.ok ? 200 : 502,
          headers: { "Cache-Control": "no-store" }
        });
      } catch (error) {
        return Response.json({
          ok: false,
          key: keyName,
          model: keyConfig.model,
          error: error instanceof Error ? error.message : "Không thể kết nối Gemini"
        }, { status: 502 });
      }
    }

    if (url.pathname === "/__test/classify" && request.method === "POST") {
      if (!env.GEMINI_API_KEY_3) {
        return Response.json({ ok: false, error: "GEMINI_API_KEY_3 chưa được cấu hình" }, { status: 503 });
      }

      let input: { prompt?: unknown };
      try {
        input = await request.json<{ prompt?: unknown }>();
      } catch {
        return Response.json({ ok: false, error: "Body phải là JSON hợp lệ" }, { status: 400 });
      }

      const prompt = typeof input.prompt === "string" && input.prompt.trim()
        ? input.prompt.trim()
        : "Reply with exactly: CLASSIFY_OK";

      const geminiResponse = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": env.GEMINI_API_KEY_3
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { maxOutputTokens: 32, temperature: 0 }
          })
        }
      );
      const body = await geminiResponse.json<{
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        error?: { code?: number; message?: string; status?: string };
      }>();

      return Response.json({
        ok: geminiResponse.ok,
        status: geminiResponse.status,
        text: body.candidates?.[0]?.content?.parts?.map(part => part.text || "").join("") || null,
        error: body.error || null
      }, { status: geminiResponse.ok ? 200 : 502 });
    }

    if (url.pathname === "/__test/pdf" && request.method === "POST") {
      const contentType = request.headers.get("content-type") || "";
      if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
        return Response.json({
          ok: false,
          error: "Request phải dùng multipart/form-data và có field file"
        }, { status: 400 });
      }

      let formData: FormData;
      try {
        formData = await request.formData();
      } catch {
        return Response.json({ ok: false, error: "Không đọc được multipart/form-data" }, { status: 400 });
      }

      const file = formData.get("file");
      if (!(file instanceof File)) {
        return Response.json({ ok: false, error: "Thiếu field file PDF" }, { status: 400 });
      }
      if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
        return Response.json({ ok: false, error: "File phải có định dạng PDF" }, { status: 400 });
      }

      return Response.json({
        ok: true,
        name: file.name,
        type: file.type,
        size: file.size
      }, { headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/__test/upload-pdf" && request.method === "POST") {
      if (!env.GEMINI_API_KEY_3) {
        return Response.json({ ok: false, error: "GEMINI_API_KEY_3 chưa được cấu hình" }, { status: 503 });
      }

      let formData: FormData;
      try {
        formData = await request.formData();
      } catch {
        return Response.json({ ok: false, error: "Không đọc được multipart/form-data" }, { status: 400 });
      }
      const file = formData.get("file");
      if (!(file instanceof File)) {
        return Response.json({ ok: false, error: "Thiếu field file PDF" }, { status: 400 });
      }
      if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
        return Response.json({ ok: false, error: "File phải có định dạng PDF" }, { status: 400 });
      }

      try {
        const uploaded = await uploadPdfToGemini(new Uint8Array(await file.arrayBuffer()), env.GEMINI_API_KEY_3);
        return Response.json({ ok: true, sourceName: file.name, size: file.size, uploaded }, {
          headers: { "Cache-Control": "no-store" }
        });
      } catch (error) {
        return Response.json({
          ok: false,
          error: error instanceof Error ? error.message : "Không upload được PDF lên Gemini"
        }, { status: 502 });
      }
    }

    if (url.pathname === "/__test/read-pdf" && request.method === "POST") {
      if (!env.GEMINI_API_KEY_3) {
        return Response.json({ ok: false, error: "GEMINI_API_KEY_3 chưa được cấu hình" }, { status: 503 });
      }

      let formData: FormData;
      try {
        formData = await request.formData();
      } catch {
        return Response.json({ ok: false, error: "Không đọc được multipart/form-data" }, { status: 400 });
      }
      const file = formData.get("file");
      if (!(file instanceof File)) {
        return Response.json({ ok: false, error: "Thiếu field file PDF" }, { status: 400 });
      }

      try {
        const uploaded = await uploadPdfToGemini(new Uint8Array(await file.arrayBuffer()), env.GEMINI_API_KEY_3);
        await waitForGeminiFile(uploaded.name, env.GEMINI_API_KEY_3);

        const geminiResponse = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": env.GEMINI_API_KEY_3
            },
            body: JSON.stringify({
              contents: [{
                parts: [
                  { file_data: { mime_type: "application/pdf", file_uri: uploaded.uri } },
                  { text: "Đọc PDF và trả lời đúng một câu: PDF này có nội dung phiếu khám sức khỏe hay không?" }
                ]
              }],
              generationConfig: { maxOutputTokens: 64, temperature: 0 }
            })
          }
        );
        const data = await geminiResponse.json<{
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          error?: { message?: string; status?: string };
        }>();
        return Response.json({
          ok: geminiResponse.ok,
          status: geminiResponse.status,
          text: data.candidates?.[0]?.content?.parts?.map(part => part.text || "").join("") || null,
          error: data.error || null
        }, { status: geminiResponse.ok ? 200 : 502 });
      } catch (error) {
        return Response.json({
          ok: false,
          error: error instanceof Error ? error.message : "Không đọc được PDF bằng Gemini"
        }, { status: 502 });
      }
    }

    if (url.pathname === "/classify" && request.method === "POST") {
      if (!env.GEMINI_API_KEY_3) {
        return Response.json({ ok: false, error: "GEMINI_API_KEY_3 chưa được cấu hình" }, { status: 503 });
      }

      let formData: FormData;
      try {
        formData = await request.formData();
      } catch {
        return Response.json({ ok: false, error: "Không đọc được multipart/form-data" }, { status: 400 });
      }

      const file = formData.get("file");
      const totalPages = Number(formData.get("totalPages"));
      const rawDocType = String(formData.get("docType") || "ADULT_18").toUpperCase();
      const docType = rawDocType === "STUDENT" ? "STUDENT" : "ADULT_18";
      if (!(file instanceof File)) {
        return Response.json({ ok: false, error: "Thiếu field file PDF" }, { status: 400 });
      }
      if (!Number.isInteger(totalPages) || totalPages < 1) {
        return Response.json({ ok: false, error: "Thiếu totalPages hợp lệ" }, { status: 400 });
      }

      try {
        const uploaded = await uploadPdfToGemini(new Uint8Array(await file.arrayBuffer()), env.GEMINI_API_KEY_3);
        await waitForGeminiFile(uploaded.name, env.GEMINI_API_KEY_3);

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
        const prompt = `Bạn là bộ phận phân loại PDF phiếu khám sức khỏe ${docType === "STUDENT" ? "học sinh" : "người lớn"}.

PDF có chính xác ${totalPages} trang. Hãy đọc toàn bộ PDF và trả về DUY NHẤT JSON theo schema, không markdown.

Quy tắc:
1. Đánh số trang bắt đầu từ 1 và không được tự bỏ qua trang.
2. Một hồ sơ bắt đầu tại trang MAIN_EXAM đầu tiên của người đó. MAIN_EXAM là trang phiếu khám chính có thông tin người khám, không phải trang xét nghiệm hoặc tài liệu phụ.
3. Các trang MAIN_EXAM tiếp theo thuộc cùng hồ sơ cho đến trước MAIN_EXAM đầu tiên của hồ sơ kế tiếp. Có thể có nhiều trang MAIN_EXAM liên tiếp.
4. Trang kết quả xét nghiệm/cận lâm sàng thuộc hồ sơ gần nhất và đánh dấu LAB.
5. Trang tài liệu bổ sung, giấy tờ phụ, X-quang, siêu âm hoặc tài liệu không phải phiếu khám chính thuộc hồ sơ gần nhất và đánh dấu ATTACHMENT.
6. Không gán một trang cho hai hồ sơ. Không tự tạo trang và không gán trang sang hồ sơ kế tiếp chỉ vì bố cục scan bị lệch.
7. Nếu không xác định chắc trang thuộc hồ sơ nào hoặc không xác định được loại trang, đưa trang đó vào unknown_pages và đặt status là REVIEW_REQUIRED.
8. segment_index phải đánh số từ 0 theo thứ tự hồ sơ xuất hiện trong PDF.
9. main_exam_pages chỉ chứa trang MAIN_EXAM; excluded_pages chỉ chứa LAB hoặc ATTACHMENT.
10. start_page/end_page là trang nhỏ nhất/lớn nhất trong toàn bộ các trang được gán cho hồ sơ.

Mục tiêu là bao phủ đủ ${totalPages} trang, giữ đúng ranh giới hồ sơ và ưu tiên an toàn khi không chắc chắn.`;
        const response = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": env.GEMINI_API_KEY_3
            },
            body: JSON.stringify({
              contents: [{ parts: [
                { text: prompt },
                { file_data: { mime_type: "application/pdf", file_uri: uploaded.uri } }
              ] }],
              generationConfig: {
                temperature: 0,
                responseMimeType: "application/json",
                responseSchema: schema
              }
            })
          }
        );
        const data = await response.json<{
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          error?: { message?: string; status?: string };
        }>();
        const text = data.candidates?.[0]?.content?.parts?.map(part => part.text || "").join("").trim() || null;
        let classification: unknown = null;
        if (text) {
          try {
            classification = JSON.parse(text.replace(/^```json\s*/i, "").replace(/```$/i, "").trim());
          } catch {
            classification = text;
          }
        }
        if (classification && typeof classification === "object" && Array.isArray((classification as any).patients)) {
          (classification as any).patients = (classification as any).patients.map((patient: any, index: number) => ({
            ...patient,
            segment_index: index
          }));
        }
        const validationError = classification && typeof classification === "object"
          ? validateBasicClassification(classification, totalPages)
          : "Gemini không trả về JSON phân loại hợp lệ.";
        return Response.json({
          ok: response.ok && !validationError,
          status: response.status,
          classification,
          error: data.error || validationError || null
        }, { status: response.ok && !validationError ? 200 : 422 });
      } catch (error) {
        return Response.json({
          ok: false,
          error: error instanceof Error ? error.message : "Không phân loại được PDF"
        }, { status: 502 });
      }
    }

    if (url.pathname === "/__test/dual-pdf" && request.method === "POST") {
      if (!env.GEMINI_API_KEY_1 || !env.GEMINI_API_KEY_2) {
        return Response.json({ ok: false, error: "Thiếu GEMINI_API_KEY_1 hoặc GEMINI_API_KEY_2" }, { status: 503 });
      }

      let formData: FormData;
      try {
        formData = await request.formData();
      } catch {
        return Response.json({ ok: false, error: "Không đọc được multipart/form-data" }, { status: 400 });
      }
      const file = formData.get("file");
      if (!(file instanceof File)) {
        return Response.json({ ok: false, error: "Thiếu field file PDF" }, { status: 400 });
      }

      try {
        const pdfBytes = new Uint8Array(await file.arrayBuffer());
        const [uploaded1, uploaded2] = await Promise.all([
          uploadPdfToGemini(pdfBytes, env.GEMINI_API_KEY_1),
          uploadPdfToGemini(pdfBytes, env.GEMINI_API_KEY_2)
        ]);
        await Promise.all([
          waitForGeminiFile(uploaded1.name, env.GEMINI_API_KEY_1),
          waitForGeminiFile(uploaded2.name, env.GEMINI_API_KEY_2)
        ]);
        const prompt = "Đọc trang đầu PDF và trả về JSON duy nhất gồm hai trường: name là tên người đầu tiên nhìn thấy, document_type là loại tài liệu.";
        const callModel = async (key: string, model: string, fileUri: string) => {
          const response = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": key
              },
              body: JSON.stringify({
                contents: [{ parts: [
                  { text: prompt },
                  { file_data: { mime_type: "application/pdf", file_uri: fileUri } }
                ] }],
                generationConfig: {
                  temperature: 0,
                  responseMimeType: "application/json",
                  maxOutputTokens: 128
                }
              })
            }
          );
          const data = await response.json<{
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
            error?: { message?: string; status?: string };
          }>();
          return {
            ok: response.ok,
            status: response.status,
            model,
            text: data.candidates?.[0]?.content?.parts?.map(part => part.text || "").join("") || null,
            error: data.error || null
          };
        };

        const startedAt = Date.now();
        const [model1, model2] = await Promise.all([
          callModel(env.GEMINI_API_KEY_1, "gemini-3.1-flash-lite", uploaded1.uri),
          callModel(env.GEMINI_API_KEY_2, "gemini-3.5-flash-lite", uploaded2.uri)
        ]);
        return Response.json({
          ok: model1.ok || model2.ok,
          elapsedMs: Date.now() - startedAt,
          model1,
          model2
        }, { status: model1.ok || model2.ok ? 200 : 502 });
      } catch (error) {
        return Response.json({
          ok: false,
          error: error instanceof Error ? error.message : "Không chạy được M1/M2 song song"
        }, { status: 502 });
      }
    }

    if (url.pathname === "/__test/dual-images" && request.method === "POST") {
      if (!env.GEMINI_API_KEY_1 || !env.GEMINI_API_KEY_2) {
        return Response.json({ ok: false, error: "Thiếu GEMINI_API_KEY_1 hoặc GEMINI_API_KEY_2" }, { status: 503 });
      }

      let formData: FormData;
      try {
        formData = await request.formData();
      } catch {
        return Response.json({ ok: false, error: "Không đọc được multipart/form-data" }, { status: 400 });
      }

      const imageEntries = [...formData.entries()]
        .filter(([name, value]) => /^page_\d+$/.test(name) && value instanceof File)
        .sort(([left], [right]) => Number(left.slice(5)) - Number(right.slice(5)));
      if (imageEntries.length === 0) {
        return Response.json({ ok: false, error: "Thiếu các field ảnh page_0, page_1..." }, { status: 400 });
      }
      if (imageEntries.length > 15) {
        return Response.json({ ok: false, error: "Batch thử nghiệm tối đa 15 ảnh" }, { status: 413 });
      }

      try {
        const imageParts = await Promise.all(imageEntries.map(async ([, value]) => {
          const image = value as File;
          const mimeType = image.type || "image/jpeg";
          return {
            inline_data: {
              mime_type: mimeType,
              data: bytesToBase64(new Uint8Array(await image.arrayBuffer()))
            }
          };
        }));
        const prompt = "Đọc các ảnh phiếu khám sức khỏe và trả về JSON duy nhất gồm patients là mảng hồ sơ, mỗi hồ sơ có segment_index, name và source_page_numbers. Không markdown.";
        const callModelOnce = async (key: string, model: string) => {
          const response = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json", "x-goog-api-key": key },
              body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }, ...imageParts] }],
                generationConfig: { temperature: 0, responseMimeType: "application/json", maxOutputTokens: 512 }
              })
            }
          );
          const data = await response.json<{
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
            error?: { message?: string; status?: string };
          }>();
          return {
            ok: response.ok,
            status: response.status,
            model,
            text: data.candidates?.[0]?.content?.parts?.map(part => part.text || "").join("") || null,
            error: data.error || null
          };
        };

        const callModel = async (key: string, model: string, _signal?: AbortSignal) => callModelOnce(key, model);
        const startedAt = Date.now();
        const runModelWithFallback = async (key: string, primaryModel: string, fallbackModel: string) => {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 25_000);
          let primary: any;
          try {
            primary = await callModel(key, primaryModel, controller.signal);
          } catch (error) {
            primary = { available: false, status: 504, error: error instanceof Error ? error.message : "Model không phản hồi." };
          } finally {
            clearTimeout(timeout);
          }
          const message = String(primary?.error || "");
          const retryable = !primary?.available && (
            [408, 425, 429, 500, 502, 503, 504].includes(Number(primary?.status)) ||
            /high demand|overloaded|temporarily unavailable|service unavailable|resource exhausted|quota|rate limit|timeout/i.test(message)
          );
          if (!retryable) return primary;

          const fallbackController = new AbortController();
          const fallbackTimeout = setTimeout(() => fallbackController.abort(), 25_000);
          try {
            const fallback: any = await callModel(key, fallbackModel, fallbackController.signal);
            return {
              ...fallback,
              error: fallback.available ? undefined : `${message} Fallback ${fallbackModel}: ${fallback.error}`,
              performance: { ...fallback.performance, fallbackFrom: primaryModel, fallbackUsed: true }
            };
          } catch (error) {
            return { ...primary, error: `${message} Fallback ${fallbackModel}: ${error instanceof Error ? error.message : "không phản hồi"}` };
          } finally {
            clearTimeout(fallbackTimeout);
          }
        };

        const [model1, model2] = await Promise.all([
          runModelWithFallback(env.GEMINI_API_KEY_1, "gemini-3.1-flash-lite", "gemini-3.5-flash-lite"),
          runModelWithFallback(env.GEMINI_API_KEY_2, "gemini-3.5-flash-lite", "gemini-3.1-flash-lite")
        ]);
        return Response.json({
          ok: model1.ok || model2.ok,
          elapsedMs: Date.now() - startedAt,
          imageCount: imageEntries.length,
          model1,
          model2
        }, { status: model1.ok || model2.ok ? 200 : 502 });
      } catch (error) {
        return Response.json({
          ok: false,
          error: error instanceof Error ? error.message : "Không chạy được batch ảnh M1/M2"
        }, { status: 502 });
      }
    }

    if (url.pathname === "/cccd" && request.method === "POST") {
      if (!env.GEMINI_API_KEY_1 || !env.GEMINI_API_KEY_2) {
        return Response.json({ ok: false, error: "Thiếu GEMINI_API_KEY_1 hoặc GEMINI_API_KEY_2" }, { status: 503 });
      }

      let body: any;
      try {
        body = await request.json();
      } catch {
        return Response.json({ ok: false, error: "Body CCCD không phải JSON hợp lệ." }, { status: 400 });
      }
      const records = body?.records;
      if (!Array.isArray(records) || records.length < 1 || records.length > 15 || records.some((record: any) =>
        !Number.isInteger(Number(record?.segment_index)) || typeof record?.base64 !== "string" || !record.base64.includes(",")
      )) {
        return Response.json({ ok: false, error: "Lô CCCD không hợp lệ; cần 1–15 ảnh trang đã phân loại." }, { status: 400 });
      }

      const cccdPrompt = `Chỉ trích xuất đúng 4 trường từ ảnh phiếu khám theo segment_index: HỌ VÀ TÊN, SỐ CCCD, NGÀY CẤP, NƠI CẤP.
Không đọc hoặc trả về trường nào khác, không suy đoán. Nếu không thấy rõ thì trả chuỗi rỗng.
Nơi cấp chỉ chuẩn hóa về một trong hai giá trị: "Bộ Công An" hoặc "Cục trưởng Cục CS QLHC về TTXH".
Trả đúng JSON object có khóa records; mỗi phần tử gồm segment_index, hoTen, soCCCD, ngayCap, noiCap.`;

      const callCccdModel = async (apiKey: string, model: string, signal: AbortSignal) => {
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST",
          headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
          signal,
          body: JSON.stringify({
            contents: [{ parts: [
              { text: cccdPrompt },
              ...records.flatMap((record: any) => [
                { text: `segment_index=${Number(record.segment_index)}` },
                { inlineData: { mimeType: "image/jpeg", data: String(record.base64).split(",")[1] } }
              ])
            ] }],
            generationConfig: {
              temperature: 0,
              responseMimeType: "application/json",
              responseSchema: {
                type: "OBJECT",
                properties: {
                  records: {
                    type: "ARRAY",
                    items: {
                      type: "OBJECT",
                      properties: {
                        segment_index: { type: "INTEGER" },
                        hoTen: { type: "STRING" },
                        soCCCD: { type: "STRING" },
                        ngayCap: { type: "STRING" },
                        noiCap: { type: "STRING" }
                      },
                      required: ["segment_index", "hoTen", "soCCCD", "ngayCap", "noiCap"]
                    }
                  }
                },
                required: ["records"]
              }
            }
          })
        });
        const data = await response.json<any>();
        const text = data?.candidates?.[0]?.content?.parts?.map((part: any) => part.text || "").join("").trim() || "";
        let parsedRecords: any[] = [];
        if (text) {
          try {
            const parsed = JSON.parse(text.replace(/^```json\s*/i, "").replace(/```$/i, "").trim());
            parsedRecords = normalizeCccdRecords(parsed?.records, records);
          } catch {
            parsedRecords = [];
          }
        }
        return {
          available: response.ok && parsedRecords.length > 0,
          status: response.status,
          model,
          records: parsedRecords,
          error: response.ok
            ? (parsedRecords.length > 0 ? undefined : "Gemini không trả dữ liệu CCCD hợp lệ.")
            : String(data?.error?.message || `Gemini HTTP ${response.status}`).slice(0, 350)
        };
      };

      const runCccdWithFallback = async (apiKey: string, primaryModel: string, fallbackModel: string) => {
        const run = async (model: string) => {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 25_000);
          try {
            return await callCccdModel(apiKey, model, controller.signal);
          } catch (error) {
            const aborted = error instanceof Error && (error.name === "AbortError" || /aborted|abort/i.test(error.message));
            return {
              available: false,
              status: 504,
              model,
              records: [],
              error: aborted ? `${model} timeout sau 25 giây.` : error instanceof Error ? error.message : "Model CCCD không phản hồi."
            };
          } finally {
            clearTimeout(timeout);
          }
        };
        const primary = await run(primaryModel);
        if (primary.available) return primary;
        const fallback = await run(fallbackModel);
        if (fallback.available) return { ...fallback, fallbackFrom: primaryModel, fallbackUsed: true };
        return { ...fallback, error: `${primary.error} Fallback ${fallbackModel}: ${fallback.error}`, fallbackFrom: primaryModel, fallbackUsed: true };
      };

      const [m1, m2] = await Promise.all([
        runCccdWithFallback(env.GEMINI_API_KEY_1, "gemini-3.1-flash-lite", "gemini-3.5-flash-lite"),
        runCccdWithFallback(env.GEMINI_API_KEY_2, "gemini-3.5-flash-lite", "gemini-3.1-flash-lite")
      ]);
      return Response.json({
        m1,
        m2,
        partial: !m1.available || !m2.available,
        failedModels: [!m1.available ? "M1" : null, !m2.available ? "M2" : null].filter(Boolean)
      }, { status: m1.available || m2.available ? 200 : 502 });
    }

    if (url.pathname === "/extract-dual" && request.method === "POST") {
      if (!env.GEMINI_API_KEY_1 || !env.GEMINI_API_KEY_2) {
        return Response.json({ ok: false, error: "Thiếu GEMINI_API_KEY_1 hoặc GEMINI_API_KEY_2" }, { status: 503 });
      }

      let formData: FormData;
      try {
        formData = await request.formData();
      } catch {
        return Response.json({ ok: false, error: "Không đọc được multipart/form-data" }, { status: 400 });
      }
      const imageEntries = [...formData.entries()]
        .filter(([name, value]) => /^page_\d+$/.test(name) && value instanceof File)
        .sort(([left], [right]) => Number(left.slice(5)) - Number(right.slice(5)));
      if (imageEntries.length === 0) {
        return Response.json({ ok: false, error: "Thiếu các field ảnh page_0, page_1..." }, { status: 400 });
      }

      let metadata: any = {};
      const rawMetadata = String(formData.get("metadata") || "");
      try {
        const candidates = [
          rawMetadata,
          decodeURIComponent(rawMetadata),
          rawMetadata
            .replace(/([{,])\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":')
            .replace(/:(ADULT_18|STUDENT)(?=[,}])/g, ':"$1"'),
          rawMetadata.startsWith("\"") && rawMetadata.endsWith("\"")
            ? rawMetadata.slice(1, -1)
            : ""
        ].filter(Boolean);
        let parsed = false;
        for (const candidate of candidates) {
          try {
            metadata = JSON.parse(candidate);
            parsed = true;
            break;
          } catch {
            // Try the next representation used by curl/PowerShell multipart.
          }
        }
        if (!parsed) throw new Error("invalid metadata");
      } catch {
        return Response.json({
          ok: false,
          error: "metadata không phải JSON hợp lệ",
          receivedLength: rawMetadata.length,
          receivedPreview: rawMetadata.slice(0, 300)
        }, { status: 400 });
      }

      try {
        const imageParts = await Promise.all(imageEntries.map(async ([name, value]) => {
          const image = value as File;
          const index = Number(name.slice(5));
          const pageNumber = Number(metadata?.pages?.[index]?.pageNumber ?? index + 1);
          return [
            { text: `BATCH_IMAGE_INDEX=${index}; ORIGINAL_PDF_PAGE=${pageNumber}` },
            { inline_data: { mime_type: image.type || "image/jpeg", data: bytesToBase64(new Uint8Array(await image.arrayBuffer())) } }
          ];
        }));
        const parts = imageParts.flat();
        const ranges = Array.isArray(metadata?.requestRanges) ? metadata.requestRanges : [];
        const docType = String(metadata?.docType || "ADULT_18");
        let prompt = `Bạn là chuyên gia trích xuất hồ sơ khám sức khỏe ${docType === "STUDENT" ? "học sinh" : "người lớn"} từ ảnh scan.
Ranh giới hồ sơ đã được KEY3 xác định, không được tự chia lại. requestRanges là: ${JSON.stringify(ranges)}.
Trả về đúng một JSON array theo schema. Mỗi segment_index phải xuất hiện đúng một lần và sao chép đúng từ requestRanges. page_start/page_end là chỉ số ảnh batch bắt đầu từ 0.
Chỉ đọc ảnh thuộc segment tương ứng. Không lấy dữ liệu từ segment khác. Giữ nguyên chữ viết tay, dấu tick, mã số và kết luận. Nếu trường không có hoặc không đọc chắc chắn thì trả chuỗi rỗng, không tự tạo dữ liệu.
Đọc đầy đủ các trường y tế trong schema, bao gồm CCCD, thể lực, mắt, tai mũi họng, răng hàm mặt, tiền sử, sản phụ khoa và kết luận. Mỗi thông tin phải đặt đúng trường tương ứng; tuyệt đối không dồn toàn bộ nội dung vào TSGD_MA_BENH. TSGD_MA_BENH chỉ chứa mã bệnh tiền sử nếu trên phiếu có ghi rõ, không chứa họ tên, địa chỉ, kết luận hoặc nội dung của trường khác. Các mã số phải là chuỗi để giữ số 0 đầu. KET_LUAN_BENH và CAC_BENH_TAT_NEU_CO phải giữ từng phát hiện trên dòng riêng nếu ảnh thể hiện như vậy.`;

        if (docType === "STUDENT") {
          prompt += `

QUY TẮC RIÊNG CHO HỒ SƠ HỌC SINH:
- Chỉ trả về các trường học sinh trong schema: thông tin hành chính cần đọc, thể lực, thị lực, thính lực, răng-hàm-mặt, ghi chú sức khỏe và kết luận chung.
- Không tự tính tuổi, BMI hoặc suy luận giới tính, nhóm máu, địa chỉ, bệnh tật.
- Đọc đúng dấu tick Có/Không và đúng nhóm khám. Nếu không nhìn rõ hoặc trường không xuất hiện trên các trang của segment thì để chuỗi rỗng.
- Bốn trường thính lực phải lấy đúng theo nhóm “nói thường” và “nói thầm”, phân biệt Tai trái/Tai phải; không dùng selector hay suy đoán từ placeholder.
- Giữ nguyên đầy đủ số CCCD, mã trường, số khám bệnh, số điện thoại và số 0 ở đầu.
- Kết luận chung phải chép theo đúng nội dung trên phiếu, không tự tạo bệnh từ các trường khác.`;
        }

        const callModel = async (key: string, model: string, signal?: AbortSignal) => {
          const startedAt = Date.now();
          const response = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json", "x-goog-api-key": key },
              signal,
              body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }, ...parts] }],
                generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: buildExtractionSchema(docType) },
                safetySettings: [
                  { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
                  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
                  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
                  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
                ]
              })
            }
          );
          const data = await response.json<{
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
            error?: { message?: string; status?: string };
          }>();
          const text = data.candidates?.[0]?.content?.parts?.map(part => part.text || "").join("").trim() || null;
          let patients: unknown[] = [];
          if (text) {
            try {
              const parsed = JSON.parse(text.replace(/^```json\s*/i, "").replace(/```$/i, "").trim());
              patients = Array.isArray(parsed) ? parsed : [];
            } catch {
              patients = [];
            }
          }
          patients = normalizeExtractedPatients(patients, ranges, docType);
          const fieldNonEmptyCounts: Record<string, number> = {};
          let nonEmptyValueCount = 0;
          const identityOnlyFields = new Set(["HO_TEN", "GIOI_TINH", "NGAY_SINH", "SO_CCCD"]);
          let meaningfulValueCount = 0;
          const responseFields = fieldsForDocType(docType);
          const segmentDiagnostics = patients.map((patient: any) => {
            const nonEmptyFields: string[] = [];
            for (const field of responseFields) {
              const value = String(patient?.[field] ?? "").trim();
              if (value) {
                fieldNonEmptyCounts[field] = (fieldNonEmptyCounts[field] || 0) + 1;
                nonEmptyValueCount++;
                if (!identityOnlyFields.has(field)) meaningfulValueCount++;
                nonEmptyFields.push(field);
              }
            }
            const catchAllLength = String(patient?.TSGD_MA_BENH ?? "").trim().length;
            return {
              segment_index: Number.isInteger(Number(patient?.segment_index)) ? Number(patient.segment_index) : null,
              nonEmptyFieldCount: nonEmptyFields.length,
              nonEmptyFields,
              tsgdMaBenhLength: catchAllLength,
              suspiciousCatchAll: catchAllLength > 500
            };
          });
          const hasUsefulData = meaningfulValueCount > 0;
          return {
            patients,
            available: response.ok && patients.length > 0 && hasUsefulData,
            status: response.status,
            error: response.ok
              ? (patients.length === 0
                ? "Gemini trả về JSON rỗng hoặc không đúng dạng."
                : hasUsefulData ? undefined : "Gemini trả hồ sơ nhưng không có trường dữ liệu y tế có giá trị.")
              : data.error?.message || `HTTP ${response.status}`,
            performance: {
              modelName: model,
              modelId: model === "gemini-3.1-flash-lite" ? "MODEL_1" : "MODEL_2",
              elapsedMs: Date.now() - startedAt,
              patientsReturned: patients.length,
              nonEmptyValueCount,
              meaningfulValueCount,
              fieldNonEmptyCounts,
              segmentDiagnostics
            }
          };
        };

        const runExtractModelWithFallback = async (key: string, primaryModel: string, fallbackModel: string) => {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 25_000);
          let primary: any;
          try {
            primary = await callModel(key, primaryModel, controller.signal);
          } catch (error) {
            const aborted = error instanceof Error && (error.name === "AbortError" || /aborted|abort/i.test(error.message));
            primary = {
              available: false,
              status: 504,
              error: aborted
                ? `${primaryModel} timeout sau 25 giây.`
                : error instanceof Error ? error.message : "Model không phản hồi."
            };
          } finally {
            clearTimeout(timeout);
          }
          const message = String(primary?.error || "");
          const retryable = !primary?.available && ([408, 425, 429, 500, 502, 503, 504].includes(Number(primary?.status)) || /high demand|overloaded|temporarily unavailable|service unavailable|resource exhausted|quota|rate limit|timeout|không có trường dữ liệu y tế|json rỗng/i.test(message));
          if (!retryable) return primary;
          const fallbackController = new AbortController();
          const fallbackTimeout = setTimeout(() => fallbackController.abort(), 25_000);
          let fallback: any;
          try {
            fallback = await callModel(key, fallbackModel, fallbackController.signal);
          } catch (error) {
            const aborted = error instanceof Error && (error.name === "AbortError" || /aborted|abort/i.test(error.message));
            fallback = {
              available: false,
              status: 504,
              error: aborted
                ? `${fallbackModel} timeout sau 25 giây.`
                : error instanceof Error ? error.message : "Model fallback không phản hồi."
            };
          } finally {
            clearTimeout(fallbackTimeout);
          }
          return {
            ...fallback,
            error: fallback.available ? undefined : `${message} Fallback ${fallbackModel}: ${fallback.error}`,
            performance: {
              ...(fallback.performance || {}),
              fallbackFrom: primaryModel,
              fallbackUsed: true
            }
          };
        };
        const [model1, model2] = await Promise.all([
          runExtractModelWithFallback(env.GEMINI_API_KEY_1, "gemini-3.1-flash-lite", "gemini-3.5-flash-lite"),
          runExtractModelWithFallback(env.GEMINI_API_KEY_2, "gemini-3.5-flash-lite", "gemini-3.1-flash-lite")
        ]);
        const hasAvailableModel = model1.available || model2.available;
        return Response.json({
          model1,
          model2,
          partial: !model1.available || !model2.available,
          failedModels: [!model1.available ? "MODEL_1" : null, !model2.available ? "MODEL_2" : null].filter(Boolean),
          error: hasAvailableModel ? undefined : [model1.error, model2.error].filter(Boolean).join(" | ") || "M1 và M2 không trả kết quả.",
          performance: { pageCount: imageEntries.length, requestRanges: ranges }
        }, { status: hasAvailableModel ? 200 : 502 });
      } catch (error) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : "Không xử lý được batch M1/M2" }, { status: 502 });
      }
    }

    return new Response("Not found", { status: 404 });
	}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }));
    }
    return withCors(await handleRequest(request, env));
  },
} satisfies ExportedHandler<Env>;
