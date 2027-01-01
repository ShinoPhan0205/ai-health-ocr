"use client";

import React, { useState, useMemo, useEffect, useRef } from "react";
import * as XLSX from "xlsx";
import { Upload, FileDown, CheckCircle, AlertTriangle, ArrowRight, ArrowLeft, Trash2, X } from "lucide-react";
import { detectPdfDocumentType, ValidPage, compressPdfForClassification, renderSelectedPdfPages } from "../lib/pdfProcessor";
import { upload } from "@vercel/blob/client";
import { set, get, del } from 'idb-keyval';

const CLOUDFLARE_WORKER_URL = (process.env.NEXT_PUBLIC_CLOUDFLARE_WORKER_URL || "").replace(/\/+$/, "");
const workerApiUrl = (path: string) => `${CLOUDFLARE_WORKER_URL}${path}`;

interface FieldData {
  m1: string;
  m2: string;
  final: string;
  status: "AGREED" | "DISAGREED" | "PARTIAL";
}

interface PatientData {
  _id: number;
  patientImages: ValidPage[];
  [key: string]: any;
}

// Các trường E:X trong biểu mẫu là thông tin hành chính; giữ nội bộ để nhận diện
// và đối chiếu bệnh nhân nhưng không hiển thị trong phần khám và không xuất Excel.
const ADMINISTRATIVE_FIELDS = new Set([
  "HO_TEN", "GIOI_TINH", "NGAY_SINH", "MA_DAN_TOC", "MATINH_CU_TRU", "MAXA_CU_TRU", "DIA_CHI", "MA_NGHE_NGHIEP",
  "NHOM_MAU", "DOI_TUONG", "NGUON_CHI_TRA", "NOI_LAM_VIEC_HOC_TAP", "DIEN_THOAI",
  "LY_DO_VV", "MA_LOAI_KCB"
]);

// Thứ tự các trường lâm sàng lấy theo đúng các cột Y:CY của file Excel mẫu.
const ADULT_CLINICAL_FIELD_ORDER = [
  "SO_KHAM_BENH",
  "SO_CCCD", "NGAYCAP_CCCD", "NOICAP_CCCD",
  "TSGD_MAC_BENH", "TSGD_MA_BENH",
  "TSBT_BENH_TRONG_5_NAM_QUA", "TSBT_BENH_THAN_KINH", "TSBT_BENH_MAT", "TSBT_BENH_TAI",
  "TSBT_BENH_TIM", "TSBT_PHAU_THUAT_TIM", "TSBT_TANG_HUYET_AP", "TSBT_KHO_THO",
  "TSBT_BENH_PHOI", "TSBT_BENH_THAN", "TSBT_NGHIEN_RUOU", "TSBT_DAI_THAO_DUONG",
  "TSBT_BENH_TAM_THAN", "TSBT_MAT_Y_THUC", "TSBT_NGAT", "TSBT_BENH_TIEU_HOA",
  "TSBT_ROI_LOAN_GIAC_NGU", "TSBT_TAI_BIEN", "TSBT_BENH_COT_SONG", "TSBT_RUOU_THUONG_XUYEN",
  "TSBT_MA_TUY", "TSBT_BENH_KHAC", "TSBT_MA_BENH_KHAC", "TSBT_DANG_DIEU_TRI_BENH",
  "TSBT_MA_BENH", "TSBT_TEN_THUOC_LIEU_LUONG", "TSBT_THAI_SAN", "TSBT_MA_BENH_THAI_SAN",
  "TSBT_TEN_THUOC_THAI_SAN", "CHIEU_CAO", "CAN_NANG", "CHI_SO_BMI", "MACH", "HUYET_AP",
  "KHAM_THE_LUC_PL", "NOI_KHOA_TUAN_HOAN", "NOI_KHOA_TUAN_HOAN_PL", "NOI_KHOA_HO_HAP",
  "NOI_KHOA_HO_HAP_PL", "NOI_KHOA_TIEU_HOA", "NOI_KHOA_TIEU_HOA_PL", "NOI_KHOA_THAN_TN_SD",
  "NOI_KHOA_THAN_TIETNIEU_PL", "NOI_KHOA_NOI_TIET", "NOI_KHOA_NOI_TIET_PL",
  "NOI_KHOA_CO_XUONG_KHOP", "NOI_KHOA_CO_XUONG_KHOP_PL", "NOI_KHOA_THAN_KINH",
  "NOI_KHOA_THAN_KINH_PL", "NOI_KHOA_TAM_THAN", "NOI_KHOA_TAM_THAN_PL", "KET_QUA_KHAM_NGOAI_KHOA",
  "KHAM_NGOAI_KHOA_PL", "KET_QUA_KHAM_DA_LIEU", "KHAM_DA_LIEU_PL", "KET_QUA_KHAM_SAN_PHU_KHOA",
  "KHAM_SAN_PHU_KHOA_PL", "KHONG_KINH_MAT_PHAI", "KHONG_KINH_MAT_TRAI", "CO_KINH_MAT_PHAI",
  "CO_KINH_MAT_TRAI", "BENH_KHAC_MAT", "KHAM_MAT_PL", "TAI_TRAI_NOI_THUONG", "TAI_TRAI_NOI_THAM",
  "TAI_PHAI_NOI_THUONG", "TAI_PHAI_NOI_THAM", "BENH_KHAC_TAI_MUI_HONG", "KHAM_TAI_MUI_HONG_PL",
  "HAM_TREN", "HAM_DUOI", "BENH_KHAC_RANG_HAM_MAT", "KHAM_RANG_HAM_MAT_PL", "PHAN_LOAI_SK",
  "KET_LUAN_BENH", "CAC_BENH_TAT_NEU_CO"
];
const ADULT_CLINICAL_FIELD_SET = new Set(ADULT_CLINICAL_FIELD_ORDER);

const MALE_ONLY_SUPPRESS_FIELDS = new Set([
  "TSBT_THAI_SAN",
  "TSBT_MA_BENH_THAI_SAN",
  "TSBT_TEN_THUOC_THAI_SAN",
  "KET_QUA_KHAM_SAN_PHU_KHOA",
  "KHAM_SAN_PHU_KHOA_PL"
]);

const CLINICAL_CLASSIFICATION_PAIRS: Array<[string, string]> = [
  ["NOI_KHOA_TUAN_HOAN", "NOI_KHOA_TUAN_HOAN_PL"],
  ["NOI_KHOA_HO_HAP", "NOI_KHOA_HO_HAP_PL"],
  ["NOI_KHOA_TIEU_HOA", "NOI_KHOA_TIEU_HOA_PL"],
  ["NOI_KHOA_THAN_TN_SD", "NOI_KHOA_THAN_TIETNIEU_PL"],
  ["NOI_KHOA_NOI_TIET", "NOI_KHOA_NOI_TIET_PL"],
  ["NOI_KHOA_CO_XUONG_KHOP", "NOI_KHOA_CO_XUONG_KHOP_PL"],
  ["NOI_KHOA_THAN_KINH", "NOI_KHOA_THAN_KINH_PL"],
  ["NOI_KHOA_TAM_THAN", "NOI_KHOA_TAM_THAN_PL"],
  ["KET_QUA_KHAM_NGOAI_KHOA", "KHAM_NGOAI_KHOA_PL"],
  ["KET_QUA_KHAM_DA_LIEU", "KHAM_DA_LIEU_PL"]
];

function isExplicitlyMaleGender(value: unknown) {
  const normalized = String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();
  const tokens = new Set(normalized.split(/\s+/).filter(Boolean));
  return tokens.has("NAM") && !tokens.has("NU") && !tokens.has("NỮ");
}

function normalizeCccdIssuePlace(value: unknown) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const normalized = raw.normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLocaleLowerCase("vi-VN")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return /\bbo cong an\b/.test(normalized)
    ? "Bộ Công An"
    : "Cục trưởng Cục CS QLHC về TTXH";
}

function isExplicitNormalClinicalText(value: unknown) {
  const text = String(value ?? "").trim();
  if (!text) return false;
  const normalized = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim();
  return normalized === "BT" || normalized === "BINH THUONG" ||
    normalized.includes("HIEN TAI CHUA PHAT HIEN BAT THUONG");
}

function setAgreedField(patient: any, key: string, value: string) {
  const currentField = patient[key] || {
    m1: "",
    m2: "",
    final: "",
    status: "DISAGREED" as const
  };
  patient[key] = {
    ...currentField,
    m1: value,
    m2: value,
    final: value,
    status: "AGREED" as const
  };
}

function syncClinicalClassification(patient: any, changedKey?: string) {
  for (const [resultKey, classificationKey] of CLINICAL_CLASSIFICATION_PAIRS) {
    if (changedKey && changedKey !== resultKey && changedKey !== classificationKey) continue;

    const resultRawValue = String(patient[resultKey]?.final ?? "");
    const resultValue = resultRawValue.trim();
    const classificationValue = String(patient[classificationKey]?.final ?? "").trim();
    const classificationIsOne = /^(1|I)$/i.test(classificationValue.replace(/\s+/g, ""));

    // Không đồng bộ khi người dùng còn đang gõ khoảng trắng đầu/cuối;
    // nếu không, thao tác nhấn Space sẽ bị hàm tự động xóa ngay lập tức.
    if (changedKey === resultKey && resultRawValue !== resultValue) continue;

    if (changedKey === classificationKey) {
      if (classificationIsOne) {
        setAgreedField(patient, resultKey, "Bình thường");
        setAgreedField(patient, classificationKey, "1");
      }
      // Khi người dùng nhập phân loại khác 1, giữ nguyên đúng giá trị vừa nhập;
      // không để kết quả cũ "Bình thường" ghi đè ngược lại trường phân loại.
      continue;
    }

    if (!changedKey && classificationIsOne && !resultValue) {
      setAgreedField(patient, resultKey, "Bình thường");
      setAgreedField(patient, classificationKey, "1");
      continue;
    }

    if (isExplicitNormalClinicalText(resultValue)) {
      setAgreedField(patient, resultKey, "Bình thường");
      setAgreedField(patient, classificationKey, "1");
    } else if (changedKey === resultKey && classificationIsOne) {
      setAgreedField(patient, classificationKey, "");
    }
  }
}

function parseVisionScore(value: unknown) {
  const match = String(value ?? "").replace(/,/g, ".").trim().match(/^(\d+(?:\.\d+)?)(?:\s*\/\s*10)?$/);
  if (!match) return null;
  const score = Number(match[1]);
  return Number.isFinite(score) ? score : null;
}

function syncEyeClassification(patient: any, changedKey?: string) {
  const eyeKeys = new Set([
    "KHONG_KINH_MAT_PHAI", "KHONG_KINH_MAT_TRAI",
    "CO_KINH_MAT_PHAI", "CO_KINH_MAT_TRAI",
    "BENH_KHAC_MAT", "KHAM_MAT_PL"
  ]);
  if (changedKey && !eyeKeys.has(changedKey)) return;

  const rightWithoutGlasses = parseVisionScore(patient.KHONG_KINH_MAT_PHAI?.final);
  const leftWithoutGlasses = parseVisionScore(patient.KHONG_KINH_MAT_TRAI?.final);
  const rightLow = rightWithoutGlasses !== null && rightWithoutGlasses < 9;
  const leftLow = leftWithoutGlasses !== null && leftWithoutGlasses < 9;
  const hasWithGlassesResult = Boolean(
    String(patient.CO_KINH_MAT_PHAI?.final ?? "").trim() ||
    String(patient.CO_KINH_MAT_TRAI?.final ?? "").trim()
  );
  const bothWithoutGlassesNormal =
    rightWithoutGlasses !== null && leftWithoutGlasses !== null && !rightLow && !leftLow;
  const currentEyeFinding = String(patient.BENH_KHAC_MAT?.final ?? "").trim();

  if (rightLow && leftLow) {
    const generated = "Hai mắt tật khúc xạ";
    setAgreedField(patient, "BENH_KHAC_MAT", currentEyeFinding && !/tật khúc xạ/i.test(currentEyeFinding) ? `${generated}; ${currentEyeFinding}` : generated);
  } else if (rightLow) {
    const generated = "Mắt phải tật khúc xạ";
    setAgreedField(patient, "BENH_KHAC_MAT", currentEyeFinding && !/tật khúc xạ/i.test(currentEyeFinding) ? `${generated}; ${currentEyeFinding}` : generated);
  } else if (leftLow) {
    const generated = "Mắt trái tật khúc xạ";
    setAgreedField(patient, "BENH_KHAC_MAT", currentEyeFinding && !/tật khúc xạ/i.test(currentEyeFinding) ? `${generated}; ${currentEyeFinding}` : generated);
  } else if (bothWithoutGlassesNormal) {
    // 9/10 hoặc 10/10 hai mắt không kính không tự sinh bệnh mắt.
    // Chỉ bỏ kết luận tật khúc xạ do quy tắc cũ sinh ra; giữ bệnh mắt khác do bác sĩ ghi.
    if (!currentEyeFinding || /tật khúc xạ/i.test(currentEyeFinding)) {
      setAgreedField(patient, "BENH_KHAC_MAT", "Bình thường");
    }
  }

  if (bothWithoutGlassesNormal && !hasWithGlassesResult) {
    setAgreedField(patient, "KHAM_MAT_PL", "1");
  } else if (rightLow || leftLow || hasWithGlassesResult) {
    const currentClassification = String(patient.KHAM_MAT_PL?.final ?? "").trim();
    const isAlreadyNonNormal = /^(2|3|4|5|II|III|IV|V)$/i.test(currentClassification.replace(/\s+/g, ""));
    setAgreedField(patient, "KHAM_MAT_PL", isAlreadyNonNormal ? currentClassification : "2");
  }
}

const NORMAL_TEXT_FIELD_EXCLUSIONS = new Set([
  "SO_KHAM_BENH", "MA_CSKCB", "MA_GTIN_CSKCB", "NGAY_VAO", "HO_TEN", "GIOI_TINH",
  "NGAY_SINH", "MA_DAN_TOC", "SO_CCCD", "NGAYCAP_CCCD", "NOICAP_CCCD", "DIA_CHI",
  "NOI_LAM_VIEC_HOC_TAP", "DIEN_THOAI", "NHOM_MAU", "CHIEU_CAO", "CAN_NANG",
  "CHI_SO_BMI", "MACH", "HUYET_AP", "PHAN_LOAI_SK", "KHAM_THE_LUC_PL",
  "KHAM_MAT_PL", "KHAM_TAI_MUI_HONG_PL", "KHAM_RANG_HAM_MAT_PL", "age", "height",
  "weight", "bmi", "pulse", "bloodPressure", "dateOfBirth", "idNumber", "idIssueDate",
  "idIssuePlace", "phone", "province", "ward", "addressDetail", "bloodGroup", "schoolCode"
]);

function normalizeHealthText(key: string, value: string, fillEmpty = false) {
  const rawText = String(value ?? "");
  // Khi đang gõ, phải giữ nguyên cả khoảng trắng ở đầu/cuối và khoảng trắng
  // giữa các từ. Chỉ chuẩn hóa sau khi textarea mất focus (fillEmpty=true).
  if (!fillEmpty) return rawText;

  const text = rawText.trim();
  if (NORMAL_TEXT_FIELD_EXCLUSIONS.has(key) || /(?:_PL$|_MA_BENH$)/.test(key)) return text;
  const normalized = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
  // Không được coi ô trống là bình thường cho mọi trường. Các trường đo,
  // thị lực và trường chỉ có dữ liệu khi bác sĩ ghi nhận phải được giữ trống.
  // Chỉ chuỗi BT/câu kết luận bình thường rõ ràng mới được chuẩn hóa.
  if (!text) return "";
  if (normalized === "BT" || normalized.includes("HIEN TAI CHUA PHAT HIEN BAT THUONG")) {
    return "Bình thường";
  }
  return text.replace(/hiện tại chưa phát hiện bất thường/gi, "Bình thường");
}

function isNormalDentalText(value: unknown) {
  const normalized = String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim();
  return !normalized || normalized === "BT" || normalized === "BINH THUONG" ||
    normalized.includes("HIEN TAI CHUA PHAT HIEN BAT THUONG");
}

function rebuildDentalSummary(patient: any) {
  const upper = String(patient.HAM_TREN?.final ?? "").trim();
  const lower = String(patient.HAM_DUOI?.final ?? "").trim();
  const findings = [upper, lower].filter(value => !isNormalDentalText(value));
  const summary = findings.length > 0
    ? Array.from(new Set(findings)).join("; ")
    : "Bình thường";

  patient.BENH_KHAC_RANG_HAM_MAT = {
    m1: summary,
    m2: summary,
    final: summary,
    status: "AGREED" as const
  };

  if (findings.length === 0) {
    patient.KHAM_RANG_HAM_MAT_PL = {
      m1: "1",
      m2: "1",
      final: "1",
      status: "AGREED" as const
    };
  }
}

function parsePositiveNumber(value: string) {
  const match = String(value ?? "").replace(/,/g, ".").match(/\d+(?:\.\d+)?/);
  const number = match ? Number(match[0]) : NaN;
  return Number.isFinite(number) && number > 0 ? number : null;
}

function isPregnancyBmiValue(value: string) {
  const normalized = String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("vi-VN");
  return /\bco\s+thai\b/.test(normalized) || /\bthai\s*\d+\s*tuan\b/.test(normalized);
}

function calculateBodyMetrics(patient: any, docType: string, changedKey?: string) {
  const keys = docType === "ADULT_18"
    ? { height: "CHIEU_CAO", weight: "CAN_NANG", bmi: "CHI_SO_BMI" }
    : { height: "height", weight: "weight", bmi: "bmi" };
  const read = (key: string) => String(patient[key]?.final ?? "").trim();
  // Trên một số phiếu, ô BMI được dùng để ghi tình trạng thai kỳ (ví dụ "Có thai 12 tuần").
  // Đây là dữ liệu có ý nghĩa, không phải BMI thiếu số; không parse hoặc ghi đè bằng phép tính.
  if (isPregnancyBmiValue(read(keys.bmi))) return;
  let height = parsePositiveNumber(read(keys.height));
  let weight = parsePositiveNumber(read(keys.weight));
  let bmi = parsePositiveNumber(read(keys.bmi));

  if (height !== null && height < 3) height *= 100;
  const availableValues = [height, weight, bmi].filter(value => value !== null).length;
  const changedMetric = changedKey === keys.height || changedKey === keys.weight || changedKey === keys.bmi;
  if (availableValues < 2) return;

  // Khi người dùng vừa xác nhận một trong ba chỉ số, ưu tiên giữ lại chỉ số
  // vừa sửa và tính lại chỉ số phụ thuộc còn lại. Điều này xử lý trường hợp
  // M1/M2 chỉ khác nhau ở một trường dù cả ba trường đều đã có giá trị.
  if (availableValues === 3) {
    if (!changedMetric) return;
    if (changedKey === keys.weight && height !== null && weight !== null) {
      bmi = weight / ((height / 100) ** 2);
    } else if (changedKey === keys.bmi && height !== null && bmi !== null) {
      weight = bmi * ((height / 100) ** 2);
    } else if (changedKey === keys.height && height !== null && weight !== null) {
      bmi = weight / ((height / 100) ** 2);
    } else {
      return;
    }
  } else if (height !== null && weight !== null && bmi === null) {
    bmi = weight / ((height / 100) ** 2);
  } else if (height !== null && bmi !== null && weight === null) {
    weight = bmi * ((height / 100) ** 2);
  } else if (weight !== null && bmi !== null && height === null) {
    height = Math.sqrt(weight / bmi) * 100;
  } else {
    return;
  }

  const values = {
    [keys.height]: height !== null ? String(Math.round(height * 10) / 10) : "",
    [keys.weight]: weight !== null ? String(Math.round(weight * 10) / 10) : "",
    [keys.bmi]: bmi !== null ? String(Math.round(bmi * 10) / 10) : ""
  };
  Object.entries(values).forEach(([key, value]) => {
    if (!value) return;
    patient[key] = { m1: value, m2: value, final: value, status: "AGREED" as const };
  });
}

// Các trường dữ liệu của mẫu Excel học sinh (cột B:AL).
const STUDENT_FIELD_ORDER = [
  "SO_KHAM_BENH", "idNumber", "fullName", "gender", "dateOfBirth", "age", "ethnicity",
  "idIssueDate", "idIssuePlace", "phone", "province", "ward", "addressDetail",
  "bloodGroup", "schoolCode", "height", "weight", "bmi", "pulse", "bloodPressure",
  "visionRightWithoutGlasses", "visionLeftWithoutGlasses",
  "visionRightWithGlasses", "visionLeftWithGlasses", "eyeOtherDiseases",
  "entOtherDiseases", "hearingLeftNormalSpeech", "hearingRightNormalSpeech",
  "hearingLeftWhisperedSpeech", "hearingRightWhisperedSpeech",
  "upperJawExamination", "lowerJawExamination",
  "dentalOtherDiseases", "prolongedSadnessAnxietyInsomniaNote",
  "abnormalBehaviorSelfHarmRiskNote", "KET_LUAN_CHUNG",
  "MEDICAL_HISTORY_NOTE", "referToFacilityDetail"
];

// Nhãn tiếng Việt chỉ phục vụ giao diện; giữ nguyên key ánh xạ để không ảnh hưởng AI/Excel.
const STUDENT_FIELD_LABELS: Record<string, string> = {
  SO_KHAM_BENH: "Số khám bệnh",
  idNumber: "Số định danh cá nhân",
  fullName: "Họ và tên",
  gender: "Giới tính",
  dateOfBirth: "Ngày tháng năm sinh",
  age: "Tuổi",
  ethnicity: "Dân tộc",
  idIssueDate: "Ngày cấp giấy tờ",
  idIssuePlace: "Nơi cấp giấy tờ",
  phone: "Điện thoại",
  province: "Tỉnh/Thành phố",
  ward: "Xã/Phường",
  addressDetail: "Địa chỉ chi tiết",
  bloodGroup: "Nhóm máu",
  schoolCode: "Mã cơ sở giáo dục",
  height: "Chiều cao (cm)",
  weight: "Cân nặng (kg)",
  bmi: "BMI",
  pulse: "Mạch",
  bloodPressure: "Huyết áp",
  visionRightWithoutGlasses: "Thị lực mắt phải không kính",
  visionLeftWithoutGlasses: "Thị lực mắt trái không kính",
  visionRightWithGlasses: "Thị lực mắt phải có kính",
  visionLeftWithGlasses: "Thị lực mắt trái có kính",
  eyeOtherDiseases: "Bệnh khác về mắt",
  entOtherDiseases: "Bệnh khác Tai-Mũi-Họng",
  hearingLeftNormalSpeech: "Tai trái – nói thường (m)",
  hearingRightNormalSpeech: "Tai phải – nói thường (m)",
  hearingLeftWhisperedSpeech: "Tai trái – nói thầm (m)",
  hearingRightWhisperedSpeech: "Tai phải – nói thầm (m)",
  upperJawExamination: "Kết quả khám hàm trên",
  lowerJawExamination: "Kết quả khám hàm dưới",
  dentalOtherDiseases: "Bệnh khác Răng-Hàm-Mặt",
  prolongedSadnessAnxietyInsomniaNote: "Buồn bã/lo âu kéo dài/mất ngủ",
  abnormalBehaviorSelfHarmRiskNote: "Hành vi bất thường/nguy cơ tự hủy hoại",
  KET_LUAN_CHUNG: "KẾT LUẬN CHUNG",
  MEDICAL_HISTORY_NOTE: "Ghi chú tiền sử bệnh tật",
  referToFacilityDetail: "Nội dung chuyển cơ sở khám chữa bệnh"
};

export default function OCRPage() {
  const [allPdfPages, setAllPdfPages] = useState<ValidPage[]>([]);
  const [adultClassification, setAdultClassification] = useState<any>(null);
  const [reconciledData, setReconciledData] = useState<PatientData[]>([]);
  const [docType, setDocType] = useState("ADULT_18");
  const [pendingDocFile, setPendingDocFile] = useState<File | null>(null);
  const [sourcePdfFileName, setSourcePdfFileName] = useState("");
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState("");
  const [pendingDeleteId, setPendingDeleteId] = useState<number | null>(null);
  const [sessionLoaded, setSessionLoaded] = useState(false);
  // Theo dõi khi người dùng chuyển sang tab khác để hiển thị trạng thái chạy nền.
  const [isTabHidden, setIsTabHidden] = useState(false);
  const originalDocumentTitleRef = useRef<string | null>(null);
  const uploadPreparationMsRef = useRef(0);

  // Tác vụ upload PDF và Dual AI vẫn chạy trong vòng đời của tab này khi tab bị ẩn.
  // Đổi tiêu đề tab để người dùng nhận biết ứng dụng đang tiếp tục xử lý ở nền.
  useEffect(() => {
    if (originalDocumentTitleRef.current === null) {
      originalDocumentTitleRef.current = document.title;
    }

    const syncBackgroundState = () => {
      const hidden = document.visibilityState === "hidden";
      setIsTabHidden(hidden);
      if (loading) {
        document.title = hidden
          ? "⏳ Đang chạy nền | Hệ thống KSK"
          : "⏳ Đang xử lý | Hệ thống KSK";
      } else {
        document.title = originalDocumentTitleRef.current || "Hệ thống KSK";
      }
    };

    syncBackgroundState();
    document.addEventListener("visibilitychange", syncBackgroundState);
    return () => document.removeEventListener("visibilitychange", syncBackgroundState);
  }, [loading]);

  // Khôi phục tiêu đề ban đầu khi rời trang.
  useEffect(() => {
    return () => {
      if (originalDocumentTitleRef.current !== null) {
        document.title = originalDocumentTitleRef.current;
      }
    };
  }, []);

  // State điều hướng
  const [patientIndex, setPatientIndex] = useState(0);
  const [globalImageIndex, setGlobalImageIndex] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });

  // Ref dùng để cuộn trang UI form
  const formScrollRef = useRef<HTMLDivElement>(null);

  // --- CÁC HÀM XỬ LÝ ZOOM & DRAG (KÉO THẢ) ---
  const handleZoomIn = () => setZoom(prev => Math.min(prev + 0.5, 5));
  const handleZoomOut = () => setZoom(prev => Math.max(prev - 0.5, 0.5));
  const handleResetZoom = () => { setZoom(1); setPosition({ x: 0, y: 0 }); };

  const handleMouseDown = (e: React.MouseEvent) => {
    setIsDragging(true);
    setDragStart({ x: e.clientX - position.x, y: e.clientY - position.y });
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!isDragging) return;
    setPosition({ x: e.clientX - dragStart.x, y: e.clientY - dragStart.y });
  };

  const handleMouseUp = () => setIsDragging(false);

  const handleWheel = (e: React.WheelEvent) => {
    if (e.deltaY < 0) handleZoomIn();
    else handleZoomOut();
  };

  const changeGlobalPage = (newIndex: number) => {
    setGlobalImageIndex(newIndex);
    handleResetZoom();
  };

  // --- TỰ ĐỘNG CUỘN LÊN ĐẦU KHI CHUYỂN BỆNH NHÂN ---
  useEffect(() => {
    if (formScrollRef.current) {
      formScrollRef.current.scrollTop = 0;
    }
  }, [patientIndex]);

  // --- 1. KHÔI PHỤC PHIÊN LÀM VIỆC KHI F5 HOẶC MỞ LẠI TRANG ---
  useEffect(() => {
    const loadSession = async () => {
      try {
        const savedPages = await get('saved_pdf_pages');
        if (savedPages && savedPages.length > 0) {
          setAllPdfPages(savedPages);
        }

        const savedDocType = await get("saved_doc_type");
        if (savedDocType === "ADULT_18" || savedDocType === "STUDENT") setDocType(savedDocType);
        const savedSourcePdfFileName = await get("saved_source_pdf_file_name");
        if (typeof savedSourcePdfFileName === "string") setSourcePdfFileName(savedSourcePdfFileName);
        const savedClassification = await get(
          savedDocType === "STUDENT" ? "saved_student_classification" : "saved_adult_classification"
        );
        if (savedClassification) setAdultClassification(savedClassification);

        const savedData = await get('saved_reconciled_data');
        if (savedData && savedData.length > 0) {
          const normalizedSavedData = savedData.map((patient: any) => {
            const field = patient?.NOICAP_CCCD;
            if (!field || typeof field !== "object") return patient;
            return {
              ...patient,
              NOICAP_CCCD: {
                ...field,
                m1: normalizeCccdIssuePlace(field.m1),
                m2: normalizeCccdIssuePlace(field.m2),
                final: normalizeCccdIssuePlace(field.final) || normalizeCccdIssuePlace(field.m1) || normalizeCccdIssuePlace(field.m2)
              }
            };
          });
          setReconciledData(normalizedSavedData);
        }
      } catch (error) {
        console.error("Lỗi khi khôi phục phiên làm việc:", error);
      } finally {
        setSessionLoaded(true);
      }
    };
    loadSession();
  }, []);

  // --- 2. TỰ ĐỘNG LƯU KẾT QUẢ AI MỖI KHI BẠN CHỈNH SỬA ---
  useEffect(() => {
    if (!sessionLoaded) return;
    // Lưu cả mảng rỗng để xóa hết bệnh nhân không làm dữ liệu cũ xuất hiện lại sau F5.
    set('saved_reconciled_data', reconciledData).catch(console.error);
  }, [reconciledData, sessionLoaded]);

  // --- 3. HÀM TẢI FILE PDF LÊN ---
  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
      setStatus("❌ Vui lòng chọn đúng file PDF.");
      e.target.value = "";
      return;
    }

    setLoading(true);
    setStatus("🔎 Đang nhận diện loại biểu mẫu ở đầu PDF...");
    try {
      const detection = await detectPdfDocumentType(file, (processed, total) => {
        setStatus(`🔎 Đang nhận diện loại PDF: ${processed}/${total} trang đầu...`);
      });
      console.info("[KSK Document Type Detection Result]", detection);
      if (detection.docType !== "ADULT_18" && detection.docType !== "STUDENT") {
        setPendingDocFile(file);
        setStatus("⚠️ Chưa thể xác định chắc chắn PDF là hồ sơ người lớn hay học sinh. Vui lòng xác nhận loại hồ sơ để tiếp tục.");
        return;
      }
      await processPdfFile(file, detection.docType);
    } catch (error: any) {
      console.error("[KSK Document Type Detection Error]", error);
      setStatus(`❌ Không thể nhận diện loại PDF: ${error?.message || "Lỗi không xác định"}`);
    } finally {
      setLoading(false);
      e.target.value = "";
    }
  }

  async function processPdfFile(file: File, selectedDocType: "ADULT_18" | "STUDENT") {
    if (selectedDocType !== "ADULT_18" && selectedDocType !== "STUDENT") {
      throw new Error("Loại hồ sơ không hợp lệ. Vui lòng chọn lại Hồ sơ người lớn hoặc Hồ sơ học sinh.");
    }
    setDocType(selectedDocType);
    setSourcePdfFileName(file.name);
    setPendingDocFile(null);
    const uploadStartedAt = Date.now();
    let completedClassification: any = null;
    setLoading(true);
    setStatus(`Đang chuẩn bị PDF ${file.name}...`);
    setAllPdfPages([]);
    setAdultClassification(null);
    setReconciledData([]);
    setPatientIndex(0);
    setGlobalImageIndex(0);

    try {
      await Promise.all([
        del("saved_pdf_pages"),
        del("saved_reconciled_data"),
        del("saved_adult_classification"),
        del("saved_student_classification"),
        del("saved_doc_type"),
        set("saved_source_pdf_file_name", file.name)
      ]);

      let flatPages: ValidPage[] = [];
      let extractMs = 0;
      let compressionMs = 0;
      let classificationMs = 0;

      if (selectedDocType === "ADULT_18" || selectedDocType === "STUDENT") {
        // Nén một bản riêng cho KEY 3. PDF gốc vẫn được giữ trong trình duyệt
        // và chỉ render các trang MAIN_EXAM để gửi M1/M2.
        const compressionStartedAt = Date.now();
        setStatus("🗜️ Đang nén PDF riêng cho KEY 3 để phân loại trang...");
        const compressed = await compressPdfForClassification(file, (processed, total) => {
          setStatus(`🗜️ Đang nén PDF cho KEY 3: ${processed}/${total} trang...`);
        });
        compressionMs = Date.now() - compressionStartedAt;

        const GEMINI_PDF_MAX_BYTES = 50 * 1024 * 1024;
        if (compressed.totalPages > 1000) {
          throw new Error(`PDF có ${compressed.totalPages} trang, vượt giới hạn 1.000 trang của luồng KEY 3 hiện tại.`);
        }
        if (compressed.compressedSizeBytes > GEMINI_PDF_MAX_BYTES) {
          throw new Error(`Sau khi nén, PDF vẫn còn ${(compressed.compressedSizeBytes / 1024 / 1024).toFixed(1)} MB. Giới hạn xử lý PDF của Gemini hiện là 50 MB; bản này chưa tự chia nhỏ vì không được phép cắt ngang hồ sơ.`);
        }

        setStatus(`☁️ Đang tải bản PDF đã nén lên Vercel Blob (${(compressed.compressedSizeBytes / 1024 / 1024).toFixed(1)} MB)...`);
        const safeFileName = file.name.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/\.pdf$/i, "");
        const blobPath = `ksk-temp/${crypto.randomUUID()}-${safeFileName || "document"}.pdf`;
        if (false) {
          const blob = await upload(blobPath, compressed.file, {
          access: "private",
          contentType: "application/pdf",
          handleUploadUrl: "/api/blob/upload",
          multipart: true,
          onUploadProgress: ({ percentage }) => {
            setStatus(`☁️ Đang tải PDF riêng tư lên Vercel Blob: ${Math.round(percentage)}%...`);
          }
          });
        }

        setStatus(`🧠 KEY 3 đang phân loại toàn bộ PDF theo biểu mẫu ${selectedDocType === "STUDENT" ? "học sinh" : "người lớn"}...`);
        const classifyStartedAt = Date.now();
        const requestDocType = selectedDocType === "STUDENT" ? "STUDENT" : "ADULT_18";
        console.info("[KSK Classification Request]", {
          docType: requestDocType,
          detectedDocType: selectedDocType
        });
        const classifyBody = new FormData();
        classifyBody.set("file", compressed.file, file.name);
        classifyBody.set("totalPages", String(compressed.totalPages));
        classifyBody.set("docType", requestDocType);
        const classifyResponse = await fetch(workerApiUrl("/classify"), {
          method: "POST",
          body: classifyBody
        });
        const classificationData = await classifyResponse.json();
        classificationMs = Date.now() - classifyStartedAt;
        if (!classifyResponse.ok) {
          const details = classificationData?.unknownPages?.length
            ? ` Trang chưa xác định: ${classificationData.unknownPages.join(", ")}.`
            : "";
          throw new Error((classificationData.error || "KEY 3 không phân loại được PDF.") + details);
        }

        const classification = classificationData.classification;
        completedClassification = classification;
        if (!classification || classification.status !== "OK" || !Array.isArray(classification.patients)) {
          throw new Error("Kết quả phân loại KEY 3 không hợp lệ.");
        }

        const mainExamPageNumbers = classification.patients
          .flatMap((patient: any) => patient.main_exam_pages || [])
          .sort((a: number, b: number) => a - b);
        if (mainExamPageNumbers.length === 0) {
          throw new Error("KEY 3 không tìm thấy trang khám sức khỏe chính nào.");
        }

        setAdultClassification(classification);
        await Promise.all([
          set("saved_doc_type", selectedDocType),
          set(selectedDocType === "STUDENT" ? "saved_student_classification" : "saved_adult_classification", classification)
        ]);

        setStatus(`🖼️ KEY 3 đã phân loại ${compressed.totalPages} trang. Đang render ${mainExamPageNumbers.length} trang MAIN_EXAM từ PDF gốc để giữ chữ viết tay...`);
        const renderStartedAt = Date.now();
        flatPages = await renderSelectedPdfPages(file, mainExamPageNumbers, (processed, total) => {
          setStatus(`🖼️ Đang render ảnh gốc MAIN_EXAM: ${processed}/${total} trang...`);
        });
        extractMs = Date.now() - renderStartedAt;

        console.info("[KSK KEY3 Classification]", {
          model: "KEY_3",
          totalPdfPages: compressed.totalPages,
          patientCount: classification.patients.length,
          mainExamPages: mainExamPageNumbers.length,
          preamblePages: classification.preamble_pages?.length || 0,
          excludedPages: classification.patients.reduce(
            (sum: number, patient: any) => sum + (patient.excluded_pages?.length || 0), 0
          ),
          compressedSizeBytes: compressed.compressedSizeBytes
        });
      }

      if (flatPages.length === 0) throw new Error("Không có trang hợp lệ để hiển thị hoặc gửi AI.");

      setAllPdfPages(flatPages);
      setStatus(`Đã chuẩn bị ${flatPages.length} trang ${selectedDocType === "ADULT_18" ? "MAIN_EXAM từ PDF gốc" : "hồ sơ học sinh"}. Đang lưu phiên làm việc...`);
      const cacheStartedAt = Date.now();
      await set("saved_pdf_pages", flatPages);
      const cacheSaveMs = Date.now() - cacheStartedAt;
      const uploadTotalMs = Date.now() - uploadStartedAt;
      uploadPreparationMsRef.current = uploadTotalMs;
      console.groupCollapsed("[KSK Performance] Upload and PDF preparation");
      console.table([
        { stage: "PDF compression for KEY 3", durationMs: compressionMs },
        { stage: "KEY 3 classification", durationMs: classificationMs },
        { stage: "Render selected original MAIN_EXAM pages", durationMs: extractMs },
        { stage: "IndexedDB cache save", durationMs: cacheSaveMs },
        { stage: "Total upload preparation", durationMs: uploadTotalMs },
        { stage: "Pages retained for review and M1/M2", durationMs: flatPages.length }
      ]);
      console.groupEnd();

      if (completedClassification) {
        const excludedCount = completedClassification.patients.reduce(
          (sum: number, patient: any) => sum + (patient.excluded_pages?.length || 0), 0
        );
        setStatus(`✅ KEY 3 phân loại xong ${completedClassification.total_pages} trang: ${completedClassification.patients.length} hồ sơ, giữ ${flatPages.length} trang MAIN_EXAM, loại ${excludedCount} trang LAB/ATTACHMENT. Đã render ảnh gốc để M1/M2 đọc.`);
      } else {
        setStatus(`✅ Đã xử lý xong ${flatPages.length} trang hồ sơ học sinh (${(uploadTotalMs / 1000).toFixed(1)} giây).`);
      }
    } catch (error: any) {
      console.error("[KSK PDF Upload/Classification Error]", error);
      setStatus(`❌ Lỗi đọc/phân loại PDF: ${error?.message || "Lỗi không xác định"}`);
      setAdultClassification(null);
      await Promise.all([
        del("saved_adult_classification"),
        del("saved_student_classification"),
        del("saved_doc_type")
      ]).catch(() => undefined);
    } finally {
      setLoading(false);
    }
  }

  async function confirmPendingDocType(selectedDocType: "ADULT_18" | "STUDENT") {
    const file = pendingDocFile;
    if (!file || loading) return;
    setPendingDocFile(null);
    await processPdfFile(file, selectedDocType);
  }

  // --- 4. HÀM GỌI API ---
  async function fetchDualWithRetry(
    pages: ValidPage[],
    retries = 1,
    patientRanges?: Array<{ segment_index: number; page_start: number; page_end: number; source_page_numbers?: number[] }>
  ): Promise<any> {
    const requestStartedAt = Date.now();
    const binaryPages = await Promise.all(pages.map(async page => ({
      pageNumber: page.pageNumber,
      blob: await fetch(page.base64).then(response => response.blob())
    })));
    // Hợp đồng metadata phải khớp với Cloudflare Worker:
    // Worker đọc `pages` và `requestRanges` để giữ đúng ranh giới từng hồ sơ.
    const metadata = {
      pages: binaryPages.map(page => ({ pageNumber: page.pageNumber })),
      docType,
      requestRanges: patientRanges || []
    };
    const metadataBytes = new TextEncoder().encode(JSON.stringify(metadata)).byteLength;
    const estimatedBinaryPayloadBytes = binaryPages.reduce((sum, page) => sum + page.blob.size, metadataBytes);

    for (let i = 0; i < retries; i++) {
      try {
        // Gửi ảnh một lần cho server. Server sẽ chạy M1 và M2 đồng thời phía server,
        // tránh nhân đôi request body base64 lớn từ browser lên Vercel.
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 265_000);
        let res: Response;
        let requestBytes = 0;
        let responseBytes = 0;
        try {
          const requestBody = new FormData();
          requestBody.set("metadata", JSON.stringify(metadata));
          binaryPages.forEach((page, index) => requestBody.set(`page_${index}`, page.blob, `page-${page.pageNumber}.jpg`));
          requestBytes = estimatedBinaryPayloadBytes;
          res = await fetch(workerApiUrl("/extract-dual"), {
            method: "POST",
            body: requestBody,
            signal: controller.signal
          });
          const responseBuffer = await res.arrayBuffer();
          responseBytes = responseBuffer.byteLength;
          const data = JSON.parse(new TextDecoder().decode(responseBuffer));
          if (!res.ok) {
            const error = new Error([data.error, data.detail].filter(Boolean).join(" ") || "Lỗi API") as Error & { status?: number };
            error.status = res.status;
            throw error;
          }
          if (process.env.NODE_ENV !== "production") {
            console.info("[KSK Local Transfer] Browser ↔ /api/extract-dual", {
              requestBytes,
              requestBytesIsEstimate: true,
              responseBytes,
              pageCount: pages.length,
              status: res.status
            });
          }
          console.info("[KSK Performance] Gemini request", {
            models: ["MODEL_1", "MODEL_2"],
            pages: pages.length,
            attempt: i + 1,
            clientRoundTripMs: Date.now() - requestStartedAt,
            serverMetrics: data.performance || null
          });
          return {
            res1: data.model1,
            res2: data.model2,
            modelAvailability: {
              model1: data.model1?.available !== false,
              model2: data.model2?.available !== false
            },
            partial: data.partial === true,
            failedModels: Array.isArray(data.failedModels) ? data.failedModels : []
          };
        } finally {
          window.clearTimeout(timeout);
        }
      } catch (err: any) {
        if (err?.name === "AbortError" || /operation was aborted|aborted/i.test(String(err?.message || ""))) {
          throw new Error("Kết nối tới Worker bị hủy do vượt thời gian chờ 265 giây; batch đã dừng để tránh gửi lại toàn bộ ảnh. Hãy kiểm tra log MODEL_1/MODEL_2 để biết model nào timeout hoặc hết quota.");
        }
        const retryableStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);
        // API server đã retry riêng từng model; không gửi lại cả batch lớn từ browser
        // nếu không có HTTP status retryable rõ ràng.
        const canRetry = err?.status !== undefined && retryableStatuses.has(err.status);
        if (i === retries - 1 || !canRetry) throw err;
        console.warn(`Lần ${i + 1} lỗi khi gọi M1/M2, thử lại một lần...`);
        await new Promise(r => setTimeout(r, 2000));
      }
    }
    throw new Error(`Không gọi được M1/M2 sau ${retries} lần thử.`);
  }

  // --- 5. HÀM XỬ LÝ AI ---
  async function runDualAI() {
    if (allPdfPages.length === 0 || loading) return;
    const aiRunStartedAt = Date.now();
    setLoading(true);
    setReconciledData([]);
    setPatientIndex(0);
    setGlobalImageIndex(0);

    try {
      // Giới hạn hiện tại: tối đa 15 trang MAIN_EXAM cho mỗi hồ sơ.
      // Ranh giới và loại trang đã do KEY 3 xác định trước; không chạy lại OCR segmentation.
      const MAX_AI_PAGES_PER_PATIENT = 15;
      const BATCH_SIZE = MAX_AI_PAGES_PER_PATIENT;
      const allM1Patients: any[] = [];
      const allM2Patients: any[] = [];
      let failedModels = new Set<string>();
      const modelFailureDetails = new Set<string>();
      const emptyModelResponses = new Set<string>();
      let adultRanges: Array<{ id: number; start: number; end: number; pageIndexes: number[] }> = [];
      let skippedIncompleteNotice = "";

      
      if (docType === "ADULT_18" || docType === "STUDENT") {
        // KEY 3 là nguồn ranh giới DUY NHẤT cho từng hồ sơ.
        if (!adultClassification || adultClassification.status !== "OK" || !Array.isArray(adultClassification.patients)) {
          throw new Error("Chưa có kết quả phân loại KEY 3. Hãy tải lại PDF để phân loại trước khi chạy M1/M2.");
        }

        const pageIndexByNumber = new Map<number, number>(
          allPdfPages.map((page, index) => [page.pageNumber, index])
        );
        adultRanges = adultClassification.patients.map((patient: any) => {
          const mainPages = Array.isArray(patient.main_exam_pages) ? patient.main_exam_pages : [];
          const indexes = mainPages.map((pageNumber: number) => pageIndexByNumber.get(Number(pageNumber)));
          if (indexes.length === 0 || indexes.some((value: number | undefined) => value === undefined)) {
            throw new Error(`Không tìm thấy đủ ảnh gốc MAIN_EXAM của hồ sơ ${Number(patient.segment_index) + 1}. Hãy tải lại PDF.`);
          }
          const validIndexes = indexes as number[];
          return {
            id: Number(patient.segment_index),
            start: Math.min(...validIndexes),
            end: Math.max(...validIndexes),
            pageIndexes: validIndexes
          };
        });

        if (adultRanges.length === 0) throw new Error("KEY 3 không xác định được hồ sơ nào.");
        if (adultRanges.some((range, index) => range.id !== index)) {
          throw new Error("KEY 3 trả về segment_index không liên tục hoặc sai thứ tự.");
        }

        const leadingPagesNotice = adultClassification.preamble_pages?.length
          ? ` Đã bỏ qua ${adultClassification.preamble_pages.length} trang đầu file không thuộc hồ sơ.`
          : "";

        const getPatientAiPages = (range: { id: number; start: number; end: number; pageIndexes: number[] }): ValidPage[] =>
          range.pageIndexes.map(index => allPdfPages[index]).filter(Boolean);

        // Kiểm tra giới hạn theo số trang MAIN_EXAM, không cắt hồ sơ.
        for (const range of adultRanges) {
          const aiPages = getPatientAiPages(range);
          if (aiPages.length === 0) {
            throw new Error(`Hồ sơ ${range.id + 1} không có trang MAIN_EXAM hợp lệ.`);
          }
          if (aiPages.length > MAX_AI_PAGES_PER_PATIENT) {
            throw new Error(`Hồ sơ ${range.id + 1} có ${aiPages.length} trang MAIN_EXAM, vượt giới hạn ${MAX_AI_PAGES_PER_PATIENT}. Hệ thống không tự cắt hồ sơ.`);
          }
          console.info("[KSK KEY3 Patient Range]", {
            segment_index: range.id,
            originalPdfStart: aiPages[0].pageNumber,
            originalPdfEnd: aiPages[aiPages.length - 1].pageNumber,
            mainExamPageCount: aiPages.length
          });
        }

        let cursor = 0;
        let batchNumber = 0;
        while (cursor < adultRanges.length) {
          let lastRangeIndex = cursor;
          let pageCount = 0;
          while (lastRangeIndex < adultRanges.length) {
            const candidateLength = getPatientAiPages(adultRanges[lastRangeIndex]).length;
            if (pageCount + candidateLength > BATCH_SIZE) break;
            pageCount += candidateLength;
            lastRangeIndex++;
          }
          if (lastRangeIndex === cursor) throw new Error("Không thể tạo lô gửi AI hợp lệ mà không cắt hồ sơ.");

          const batchRanges = adultRanges.slice(cursor, lastRangeIndex);
          const batchPages: ValidPage[] = [];
          const requestRanges = batchRanges.map(range => {
            const patientPages = getPatientAiPages(range);
            const localStart = batchPages.length;
            batchPages.push(...patientPages);
            return {
              segment_index: range.id,
              page_start: localStart,
              page_end: localStart + patientPages.length - 1,
              source_page_numbers: patientPages.map(page => page.pageNumber)
            };
          });

          if (batchPages.length === 0 || batchPages.length > BATCH_SIZE) {
            throw new Error("Lô gửi AI không hợp lệ sau khi tạo từ MAIN_EXAM pages.");
          }

          batchNumber++;
          setStatus(`🧠 Đang gửi đợt ${batchNumber} — ${batchRanges.length} hồ sơ, ${batchPages.length}/15 trang MAIN_EXAM cho M1 và M2...${batchNumber === 1 ? leadingPagesNotice : ""}`);
          const batchStartedAt = Date.now();

          // Browser chỉ gửi một request body; /api/extract-dual chạy M1/M2
          // độc lập và đồng thời phía server.
          const batchWaitTimer = window.setInterval(() => {
            const elapsedSeconds = Math.floor((Date.now() - batchStartedAt) / 1000);
            setStatus(`🧠 Đang chờ M1/M2 hoàn tất đợt ${batchNumber} (${elapsedSeconds}s) — ${batchRanges.length} hồ sơ, ${batchPages.length} trang...`);
          }, 5000);
          let dualResult: any;
          try {
            dualResult = await fetchDualWithRetry(batchPages, 1, requestRanges);
          } finally {
            window.clearInterval(batchWaitTimer);
          }
          const {
            res1,
            res2,
            failedModels: batchFailedModels
          } = dualResult;
          batchFailedModels.forEach((model: string) => {
            failedModels.add(model);
            const result = model === "MODEL_1" ? res1 : res2;
            const reason = String(result?.error || "Không có thông tin lỗi từ API").slice(0, 350);
            modelFailureDetails.add(`${model} (đợt ${batchNumber}): ${reason}`);
          });

          for (const [modelName, result] of [["MODEL_1", res1], ["MODEL_2", res2]] as const) {
            const metrics = result?.performance;
            console.info("[KSK Browser Model Diagnostic]", {
              batch: batchNumber,
              modelId: modelName,
              available: result?.available !== false,
              attempts: result?.attempts ?? metrics?.attempts ?? null,
              error: result?.error || null,
              modelName: metrics?.modelName ?? null,
              modelVersion: metrics?.modelVersion ?? null,
              patientsReturned: metrics?.patientsReturned ?? result?.patients?.length ?? 0,
              nonEmptyValueCount: metrics?.nonEmptyValueCount ?? null,
              fieldNonEmptyCounts: metrics?.fieldNonEmptyCounts ?? null,
              finishReason: metrics?.finishReason ?? null,
              promptBlockReason: metrics?.promptBlockReason ?? null
            });
            if (
              result?.available !== false &&
              Array.isArray(result?.patients) &&
              result.patients.length > 0 &&
              metrics?.nonEmptyValueCount === 0
            ) {
              emptyModelResponses.add(`${modelName} (đợt ${batchNumber}): API trả hồ sơ nhưng tất cả trường dữ liệu rỗng`);
            }
          }

          console.info("[KSK Performance] Dual AI batch completed", {
            batch: batchNumber,
            patients: batchRanges.length,
            pages: batchPages.length,
            wallTimeMs: Date.now() - batchStartedAt
          });

          const attachAuthoritativeRanges = (patients: any[], model: string) => {
            const mapped = new Map<number, any>();
            (Array.isArray(patients) ? patients : []).forEach(patient => {
              const segmentId = Number(patient.segment_index);
              const range = adultRanges.find(item => item.id === segmentId);
              if (!range || mapped.has(segmentId)) return;
              mapped.set(segmentId, {
                ...patient,
                page_start: range.start,
                page_end: range.end,
                _sourceModel: model,
                _segmentIndex: segmentId
              });
            });
            return mapped;
          };

          const mappedM1 = attachAuthoritativeRanges(res1.patients, "M1");
          const mappedM2 = attachAuthoritativeRanges(res2.patients, "M2");
          for (const range of batchRanges) {
            const p1 = mappedM1.get(range.id);
            const p2 = mappedM2.get(range.id);
            if (p1) allM1Patients.push(p1);
            if (p2) allM2Patients.push(p2);
          }
          cursor = lastRangeIndex;
        }
      }

      setStatus("🔄 Đang đối chiếu độc lập kết quả M1 và M2...");

      const reconciliationStartedAt = Date.now();
      const normalize = (value: any) => String(value ?? "").normalize("NFC").trim().replace(/\s+/g, " ").toLocaleUpperCase("vi-VN");
      const getName = (p: any) => normalize(p.HO_TEN || p.ho_ten || p.Ho_Ten || p.fullName);
      const getDob = (p: any) => normalize(p.NGAY_SINH || p.dateOfBirth || p.ngay_sinh);
      const getId = (p: any) => normalize(p.SO_CCCD || p.idNumber || p.cccd || p.SO_CMND);
      const hasStrongIdentity = (a: any, b: any) => {
        const aId = getId(a), bId = getId(b);
        if (aId && bId && aId === bId) return true;
        const aName = getName(a), bName = getName(b);
        const aDob = getDob(a), bDob = getDob(b);
        return !!aName && !!bName && aName === bName && !!aDob && !!bDob && aDob === bDob;
      };

      let groups: Array<{ a: any; b: any; start: number; end: number; warning?: string }> = [];

      if (docType === "ADULT_18" || docType === "STUDENT") {
        // Ghép theo segment_index do KEY 3 xác định, không dùng tên bệnh nhân làm khóa.
        const m1BySegment = new Map<number, any>(allM1Patients.map(p => [p._segmentIndex, p]));
        const m2BySegment = new Map<number, any>(allM2Patients.map(p => [p._segmentIndex, p]));
        groups = adultRanges.map(range => {
          const a = m1BySegment.get(range.id) || null;
          const b = m2BySegment.get(range.id) || null;
          return {
            a, b, start: range.start, end: range.end,
            warning: !a || !b ? "Một trong hai mô hình không trả về hồ sơ này. Cần kiểm tra kết quả và ảnh gốc." : ""
          };
        });
      } else {
        // Logic ghép cũ cho hồ sơ học sinh: ghép cùng mô hình theo định danh mạnh, rồi đối chiếu M1/M2 theo vùng trang.
        const mergeAdjacentByIdentity = (records: any[]) => {
          const sorted = [...records].sort((a, b) => a.page_start - b.page_start);
          const merged: any[] = [];
          for (const record of sorted) {
            const previous = merged[merged.length - 1];
            if (previous && record.page_start <= previous.page_end + 2 && hasStrongIdentity(previous, record)) {
              previous.page_end = Math.max(previous.page_end, record.page_end);
              Object.keys(record).forEach(key => { if (!previous[key] && record[key]) previous[key] = record[key]; });
            } else merged.push({ ...record });
          }
          return merged;
        };
        const m1 = mergeAdjacentByIdentity(allM1Patients);
        const m2 = mergeAdjacentByIdentity(allM2Patients);
        const candidatePairs: Array<{ i: number; j: number; overlap: number }> = [];
        m1.forEach((a, i) => m2.forEach((b, j) => {
          const overlap = Math.max(0, Math.min(a.page_end, b.page_end) - Math.max(a.page_start, b.page_start) + 1);
          if (overlap > 0) candidatePairs.push({ i, j, overlap });
        }));
        candidatePairs.sort((a, b) => b.overlap - a.overlap);
        const pairedM1 = new Set<number>();
        const pairedM2 = new Set<number>();
        for (const pair of candidatePairs) {
          if (pairedM1.has(pair.i) || pairedM2.has(pair.j)) continue;
          const a = m1[pair.i], b = m2[pair.j];
          const idA = getId(a), idB = getId(b), nameA = getName(a), nameB = getName(b), dobA = getDob(a), dobB = getDob(b);
          const sameId = !!idA && !!idB && idA === idB;
          const identityConflict = (!!idA && !!idB && idA !== idB) ||
            (!sameId && !!nameA && !!nameB && nameA !== nameB) ||
            (!sameId && !!nameA && !!nameB && nameA === nameB && !!dobA && !!dobB && dobA !== dobB);
          if (identityConflict) continue;
          pairedM1.add(pair.i); pairedM2.add(pair.j);
          groups.push({ a, b, start: Math.min(a.page_start, b.page_start), end: Math.max(a.page_end, b.page_end) });
        }
        m1.forEach((a, i) => { if (!pairedM1.has(i)) groups.push({ a, b: null, start: a.page_start, end: a.page_end, warning: "Chỉ có kết quả từ M1 hoặc chưa tìm được bản ghi đối chiếu; cần kiểm tra ảnh." }); });
        m2.forEach((b, j) => { if (!pairedM2.has(j)) groups.push({ a: null, b, start: b.page_start, end: b.page_end, warning: "Chỉ có kết quả từ M2 hoặc chưa tìm được bản ghi đối chiếu; cần kiểm tra ảnh." }); });
        groups.sort((a, b) => a.start - b.start);
      }

      if (failedModels.size > 0) {
        const modelWarning = `Không thể nhận kết quả từ ${Array.from(failedModels).join(", ")} sau khi retry; cần kiểm tra hồ sơ và ảnh gốc.`;
        groups.forEach(group => {
          group.warning = group.warning ? `${group.warning} ${modelWarning}` : modelWarning;
        });
      }

      const allReconciledData: PatientData[] = groups.map((group, index) => {
        // Không sao chép kết quả một model sang cột model còn thiếu; phải thể hiện đúng model nào chưa trả kết quả.
        const p1 = group.a || {};
        const p2 = group.b || {};
        const startPage = Math.max(0, Math.min(group.start, allPdfPages.length - 1));
        const endPage = Math.max(startPage, Math.min(group.end, allPdfPages.length - 1));
        const patientImages = allPdfPages.slice(startPage, endPage + 1);
        const patientReconciled: any = { _id: index, patientImages, _groupingWarning: group.warning || "" };

        let allKeys = Array.from(new Set([...Object.keys(p1), ...Object.keys(p2)]));
        allKeys = allKeys.filter(key => !["_id", "page_start", "page_end", "segment_index", "SO_TRANG_PDF", "_sourceModel", "_segmentIndex"].includes(key));
        if (docType === "ADULT_18") {
          // Luôn tạo đủ các trường lâm sàng người lớn, kể cả khi cả hai model để trống.
          allKeys = Array.from(new Set([...ADULT_CLINICAL_FIELD_ORDER, ...allKeys]));
          const fieldOrder = new Map(ADULT_CLINICAL_FIELD_ORDER.map((key, index) => [key, index]));
          allKeys.sort((a, b) => (fieldOrder.get(a) ?? 10000) - (fieldOrder.get(b) ?? 10000));
          if (!allKeys.includes("KET_QUA_KHAM_SAN_PHU_KHOA")) allKeys.push("KET_QUA_KHAM_SAN_PHU_KHOA");
          if (!allKeys.includes("KHAM_SAN_PHU_KHOA_PL")) allKeys.push("KHAM_SAN_PHU_KHOA_PL");
          allKeys = allKeys.filter(k => k !== "KET_QUA_KHAM_SAN_PHU_KHOA" && k !== "KHAM_SAN_PHU_KHOA_PL");
          let insertIndex = allKeys.indexOf("KHAM_DA_LIEU_PL");
          if (insertIndex === -1) insertIndex = allKeys.indexOf("DA_LIEU_PL");
          if (insertIndex === -1) insertIndex = allKeys.indexOf("DA_LIEU");
          if (insertIndex !== -1) allKeys.splice(insertIndex + 1, 0, "KET_QUA_KHAM_SAN_PHU_KHOA", "KHAM_SAN_PHU_KHOA_PL");
          else {
            const matIndex = allKeys.indexOf("MAT");
            if (matIndex !== -1) allKeys.splice(matIndex, 0, "KET_QUA_KHAM_SAN_PHU_KHOA", "KHAM_SAN_PHU_KHOA_PL");
            else allKeys.push("KET_QUA_KHAM_SAN_PHU_KHOA", "KHAM_SAN_PHU_KHOA_PL");
          }
        } else {
          allKeys = Array.from(new Set([...STUDENT_FIELD_ORDER, ...allKeys]));
          const fieldOrder = new Map(STUDENT_FIELD_ORDER.map((key, index) => [key, index]));
          allKeys.sort((a, b) => (fieldOrder.get(a) ?? 10000) - (fieldOrder.get(b) ?? 10000));
        }

        const genderValues = docType === "ADULT_18"
          ? [p1.GIOI_TINH, p2.GIOI_TINH].map(value => String(value ?? "").trim()).filter(Boolean)
          : [];
        const isMaleAdultRecord = genderValues.length > 0 && genderValues.every(isExplicitlyMaleGender);

        allKeys.forEach(key => {
          let val1 = String(p1[key] ?? "").trim();
          let val2 = String(p2[key] ?? "").trim();
          const suppressMaleGynecology = isMaleAdultRecord && MALE_ONLY_SUPPRESS_FIELDS.has(key);
          if (suppressMaleGynecology) {
            val1 = "";
            val2 = "";
          } else {
            val1 = normalizeHealthText(key, val1, true);
            val2 = normalizeHealthText(key, val2, true);
          }
          if (key === "NOICAP_CCCD") {
            val1 = normalizeCccdIssuePlace(val1);
            val2 = normalizeCccdIssuePlace(val2);
          }
          if (key.toUpperCase().includes("BMI")) { val1 = val1.replace(/,/g, "."); val2 = val2.replace(/,/g, "."); }
          if (key.toUpperCase().includes("BENH_TAT")) {
            const emptyKeywords = ["không", "không có", "null", "none", ""];
            if (emptyKeywords.includes(val1.toLowerCase())) val1 = "";
            if (emptyKeywords.includes(val2.toLowerCase())) val2 = "";
          }
          const hearingDefaults: Record<string, string> = {
            TAI_TRAI_NOI_THUONG: "5",
            TAI_PHAI_NOI_THUONG: "5",
            TAI_TRAI_NOI_THAM: "0.5",
            TAI_PHAI_NOI_THAM: "0.5"
          };
          if (docType === "ADULT_18" && hearingDefaults[key]) {
            // Giá trị mặc định cố định: không cho OCR nhầm 15/10 ghi đè 5/0.5.
            val1 = hearingDefaults[key];
            val2 = hearingDefaults[key];
          }
          const hasMissingModel = !group.a || !group.b;
          const hasAnyValue = Boolean(val1 || val2);
          const isSystemDefault = docType === "ADULT_18" && Boolean(hearingDefaults[key]);
          const hasAnyModelRecord = Boolean(group.a || group.b);
          const isAgreed = hasAnyModelRecord && val1.toLowerCase() === val2.toLowerCase();
          patientReconciled[key] = {
            m1: val1,
            m2: val2,
            final: isAgreed ? val1 : (val1 || val2),
            status: !hasAnyModelRecord
              ? "PARTIAL"
              : hasMissingModel && hasAnyValue && !isSystemDefault
              ? "PARTIAL"
              : (isAgreed ? "AGREED" : "DISAGREED")
          };
        });
        if (docType === "ADULT_18") {
          syncClinicalClassification(patientReconciled);
          syncEyeClassification(patientReconciled);
          rebuildDentalSummary(patientReconciled);
        }
        calculateBodyMetrics(patientReconciled, docType);
        return patientReconciled as PatientData;
      });

      const reconciliationMs = Date.now() - reconciliationStartedAt;
      setReconciledData(allReconciledData);
      setPatientIndex(0);
      setGlobalImageIndex(0);
      const needsReview = allReconciledData.filter(p => p._groupingWarning).length;
      const aiRunTotalMs = Date.now() - aiRunStartedAt;
      console.groupCollapsed("[KSK Performance] Dual AI and reconciliation");
      console.table([
        { stage: "AI + reconciliation total", durationMs: aiRunTotalMs },
        { stage: "Full upload-to-result total", durationMs: uploadPreparationMsRef.current + aiRunTotalMs },
        { stage: "Reconciliation/result preparation", durationMs: reconciliationMs },
        { stage: "Patients displayed", durationMs: allReconciledData.length }
      ]);
      console.groupEnd();
      const fullPipelineMs = uploadPreparationMsRef.current + aiRunTotalMs;
      const diagnosticNotice = [
        ...Array.from(modelFailureDetails),
        ...Array.from(emptyModelResponses)
      ].join(" | ");
      setStatus(`🎉 Hoàn tất ${allReconciledData.length} hồ sơ. AI: ${(aiRunTotalMs / 1000).toFixed(1)} giây; từ lúc tải PDF đến kết quả: ${(fullPipelineMs / 1000).toFixed(1)} giây. ${diagnosticNotice ? `Cần kiểm tra: ${diagnosticNotice}` : needsReview ? `Có ${needsReview} hồ sơ cần kiểm tra do thiếu kết quả từ một model.` : "M1 và M2 đã được đối chiếu theo ranh giới MAIN_EXAM do KEY 3 xác nhận."}${skippedIncompleteNotice}`);
    } catch (error: any) {
      console.error(error);
      setStatus("❌ Lỗi: " + error.message);
    } finally {
      setLoading(false);
    }
  }

  // --- XÓA HỒ SƠ BỆNH NHÂN ---
  async function confirmDeletePatient() {
    if (pendingDeleteId === null) return;

    const deleteIndex = reconciledData.findIndex(p => p._id === pendingDeleteId);
    if (deleteIndex === -1) {
      setPendingDeleteId(null);
      return;
    }

    const updated = reconciledData.filter(p => p._id !== pendingDeleteId);
    setReconciledData(updated);

    // Giữ chỉ số đang chọn hợp lệ sau khi xóa.
    if (updated.length === 0) {
      setPatientIndex(0);
      setGlobalImageIndex(0);
      await del("saved_reconciled_data");
    } else if (patientIndex > deleteIndex) {
      setPatientIndex(patientIndex - 1);
    } else if (patientIndex === deleteIndex) {
      setPatientIndex(Math.min(deleteIndex, updated.length - 1));
    }

    setPendingDeleteId(null);
  }

  // --- 6. CÁC HÀM TIỆN ÍCH KHÁC ---
  function buildSequentialMedicalVisitNumbers(firstValue: string, count: number) {
    const normalized = String(firstValue ?? "").trim();
    const match = normalized.match(/^(\d+)(.*)$/);
    if (!match || count <= 0) return null;

    const [, numericPart, suffix] = match;
    const startNumber = Number(numericPart);
    if (!Number.isSafeInteger(startNumber)) return null;

    return Array.from({ length: count }, (_, index) => {
      const nextNumber = String(startNumber + index).padStart(numericPart.length, "0");
      return `${nextNumber}${suffix}`;
    });
  }

  function handleSelectModelForPatient(modelKey: "m1" | "m2") {
    setReconciledData(previous => previous.map((patient, index) => {
      if (index !== patientIndex) return patient;

      const selectedPatient: PatientData = { ...patient };
      Object.keys(selectedPatient).forEach(key => {
        const field = selectedPatient[key];
        if (!field || typeof field !== "object" || !("m1" in field) || !("m2" in field)) return;

        selectedPatient[key] = {
          ...field,
          final: String(field[modelKey] ?? ""),
          status: "AGREED" as const
        };
      });

      if (docType === "ADULT_18") {
        syncClinicalClassification(selectedPatient);
        syncEyeClassification(selectedPatient);
        rebuildDentalSummary(selectedPatient);
      }
      calculateBodyMetrics(selectedPatient, docType);
      return selectedPatient;
    }));
  }

  function handleFieldChange(key: string, newValue: string, fillEmpty = false) {
    setReconciledData(previous => {
      const updated = previous.map((patient, index) => {
        if (index !== patientIndex) return patient;

        const currentField = patient[key] || {
          m1: "",
          m2: "",
          final: "",
          status: "DISAGREED" as const
        };

        return {
          ...patient,
          [key]: {
            ...currentField,
            final: normalizeHealthText(key, newValue, fillEmpty),
            status: "AGREED" as const
          }
        };
      });

      if (fillEmpty && ["CHIEU_CAO", "CAN_NANG", "CHI_SO_BMI", "height", "weight", "bmi"].includes(key)) {
        calculateBodyMetrics(updated[patientIndex], docType, key);
      }

      if (docType === "ADULT_18" && ["HAM_TREN", "HAM_DUOI"].includes(key)) {
        rebuildDentalSummary(updated[patientIndex]);
      }

      if (docType === "ADULT_18" && CLINICAL_CLASSIFICATION_PAIRS.some(([resultKey, classificationKey]) => key === resultKey || key === classificationKey)) {
        syncClinicalClassification(updated[patientIndex], key);
      }

      if (docType === "ADULT_18" && [
        "KHONG_KINH_MAT_PHAI", "KHONG_KINH_MAT_TRAI", "CO_KINH_MAT_PHAI", "CO_KINH_MAT_TRAI",
        "KHAM_MAT_PL"
      ].includes(key)) {
        syncEyeClassification(updated[patientIndex], key);
      }

      // Khi sửa Số khám bệnh của hồ sơ đầu tiên, sinh lại dãy số cho các hồ sơ sau.
      // Chỉ áp dụng khi phần đầu là một chuỗi số liên tục; mã phía sau được giữ nguyên.
      if (key === "SO_KHAM_BENH" && patientIndex === 0) {
        const sequentialNumbers = buildSequentialMedicalVisitNumbers(newValue, updated.length);
        if (sequentialNumbers) {
          return updated.map((patient, index) => {
            if (index === 0) return patient;

            const currentField = patient.SO_KHAM_BENH || {
              m1: "",
              m2: "",
              final: "",
              status: "DISAGREED" as const
            };
            const generatedValue = sequentialNumbers[index];

            return {
              ...patient,
              SO_KHAM_BENH: {
                ...currentField,
                m1: generatedValue,
                m2: generatedValue,
                final: generatedValue,
                status: "AGREED" as const
              }
            };
          });
        }
      }

      return updated;
    });
  }

  const totalConflicts = useMemo(() => {
    let count = 0;
    reconciledData.forEach(p => {
      Object.keys(p || {}).forEach(k => {
        if (k !== "_id" && k !== "patientImages" && k !== "_groupingWarning" &&
            (docType !== "ADULT_18" || ADULT_CLINICAL_FIELD_SET.has(k)) &&
            (p[k]?.status === "DISAGREED" || p[k]?.status === "PARTIAL")) {
          count++;
        }
      });
    });
    return count;
  }, [reconciledData, docType]);

  
async function exportToExcel() {
  if (reconciledData.length === 0 || totalConflicts > 0) return;

  // Tránh sao chép tham chiếu style giữa workbook.
  const cloneExcelValue = (value: any) => {
    if (value === undefined || value === null) return value;
    return JSON.parse(JSON.stringify(value));
  };


  // Loại bỏ ký tự không hợp lệ theo chuẩn XML 1.0 trước khi ghi vào Excel.
  // Giữ nguyên tiếng Việt, dấu câu, xuống dòng và tab.
  const sanitizeExcelValue = (value: any): any => {
    if (value === null || value === undefined) return "";

    if (typeof value !== "string") return value;

    let cleaned = "";

    for (const char of value) {
      const code = char.codePointAt(0)!;

      const isValidXmlCharacter =
        code === 0x09 ||
        code === 0x0A ||
        code === 0x0D ||
        (code >= 0x20 && code <= 0xD7FF) ||
        (code >= 0xE000 && code <= 0xFFFD) ||
        (code >= 0x10000 && code <= 0x10FFFF);

      if (isValidXmlCharacter) {
        cleaned += char;
      }
    }

    // Excel giới hạn tối đa 32.767 ký tự trong một ô.
    return cleaned.slice(0, 32767);
  };


  // Thu hồi URL sau khi trình duyệt có thời gian tiếp nhận lệnh tải file.
  const downloadWorkbook = (buffer: any, fileName: string) => {
    const blob = new Blob([new Uint8Array(buffer)], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    });

    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    link.style.display = "none";

    document.body.appendChild(link);
    link.click();
    link.remove();

    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 2000);
  };

  const getDateString = () => {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Ho_Chi_Minh",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(new Date());

    const getPart = (type: string) =>
      parts.find(part => part.type === type)?.value || "00";

    return `${getPart("year")}-${getPart("month")}-${getPart("day")}`;
  };

  const getOutputFileName = (fallbackName: string) => {
    const sourceBaseName = sourcePdfFileName.trim().replace(/\.pdf$/i, "");
    return sourceBaseName ? `${sourceBaseName}.xlsx` : fallbackName;
  };

  try {
    const ExcelJSModule: any = await import("exceljs");
    const ExcelJS = ExcelJSModule.default || ExcelJSModule;

    // =========================================================
    // NGƯỜI LỚN
    // =========================================================
    if (docType === "ADULT_18") {
      const templateResponse = await fetch("/templates/form-chuan.xlsx");

      if (!templateResponse.ok) {
        throw new Error(
          "Không tải được mẫu Excel. Hãy kiểm tra public/templates/form-chuan.xlsx."
        );
      }

      const templateBuffer = await templateResponse.arrayBuffer();

      const sourceWorkbook = new ExcelJS.Workbook();
      await sourceWorkbook.xlsx.load(templateBuffer);

      const sourceWorksheet =
        sourceWorkbook.getWorksheet("Trang_tính1") ||
        sourceWorkbook.worksheets[0];

      if (!sourceWorksheet) {
        throw new Error("File mẫu người lớn không có sheet dữ liệu.");
      }

      // Khôi phục logic xuất người lớn trước đây:
      // giữ A:F (bao gồm HO_TEN) và toàn bộ cột từ Z đến cột cuối mẫu.
      // Loại bỏ G:Y.
      const lastSourceColumn = sourceWorksheet.columnCount;
      const sourceColumns: number[] = [
        1, 2, 3, 4, 5, 6,
        ...Array.from({ length: lastSourceColumn }, (_, index) => index + 1).filter(sourceCol =>
          ["SO_CCCD", "NGAYCAP_CCCD", "NOICAP_CCCD"].includes(String(sourceWorksheet.getRow(2).getCell(sourceCol).value ?? "").trim())
        ),
        ...Array.from(
          { length: Math.max(0, lastSourceColumn - 25) },
          (_, index) => 26 + index
        )
      ];

      const sourceToOutputColumn = new Map<number, number>();

      sourceColumns.forEach((sourceCol, index) => {
        sourceToOutputColumn.set(sourceCol, index + 1);
      });

      const columnCount = sourceColumns.length;
      const dataStartRow = 4;
      const lastOutputRow = dataStartRow + reconciledData.length - 1;
      const lastOutputColumn = sourceColumns.length;

      const outputWorkbook = new ExcelJS.Workbook();

      outputWorkbook.creator = "He thong KSK";
      outputWorkbook.lastModifiedBy = "He thong KSK";
      outputWorkbook.created = new Date();
      outputWorkbook.modified = new Date();

      const worksheet = outputWorkbook.addWorksheet(
        sourceWorksheet.name || "Trang_tính1"
      );

      // Giữ các thiết lập cơ bản của sheet.
      worksheet.properties = cloneExcelValue(sourceWorksheet.properties || {});
      worksheet.views = cloneExcelValue(sourceWorksheet.views || []);
      worksheet.pageMargins = cloneExcelValue(sourceWorksheet.pageMargins);
      worksheet.headerFooter = cloneExcelValue(sourceWorksheet.headerFooter);
      worksheet.state = sourceWorksheet.state;

      // Sao chép thiết lập cột theo đúng cột nguồn.
      const compactFieldPattern =
        /(PL$|_MA_BENH$|_NOI_THUONG$|_NOI_THAM$|^MACH$|^HUYET_AP$|^CHI_SO_BMI$)/;

      const mediumFieldPattern =
        /(CHIEU_CAO|CAN_NANG|HAM_TREN|HAM_DUOI)/;

      const wideFieldPattern =
        /(KET_LUAN|BENH_TAT|BENH_KHAC|TIEU_HOA|HO_HAP|CO_XUONG_KHOP|THAN_KINH|TAM_THAN|DA_LIEU|SAN_PHU_KHOA)/;

      sourceColumns.forEach((sourceCol, index) => {
        const sourceColumn = sourceWorksheet.getColumn(sourceCol);
        const outputColumn = worksheet.getColumn(index + 1);

        outputColumn.width = sourceColumn.width || 12;
        outputColumn.hidden = sourceColumn.hidden;
        outputColumn.outlineLevel = sourceColumn.outlineLevel || 0;
        outputColumn.style = cloneExcelValue(sourceColumn.style || {});

        const fieldKey = String(
          sourceWorksheet.getRow(2).getCell(sourceCol).value ?? ""
        ).trim();

        let width = sourceColumn.width || 12;

        if (index === 0) {
          width = 6;
        } else if (compactFieldPattern.test(fieldKey)) {
          width = 10;
        } else if (mediumFieldPattern.test(fieldKey)) {
          width = 14;
        } else if (wideFieldPattern.test(fieldKey)) {
          width = 25;
        } else if (fieldKey) {
          width = Math.max(13, Math.min(width, 20));
        }

        outputColumn.width = width;
      });

      // Sao chép hàng tiêu đề, mã trường, hướng dẫn và style từ mẫu.
      // Các hàng dữ liệu được lấy style từ hàng mẫu số 4.
      for (let rowNumber = 1; rowNumber <= lastOutputRow; rowNumber++) {
        const sourceRowNumber =
          rowNumber <= 3
            ? rowNumber
            : Math.min(dataStartRow, sourceWorksheet.rowCount || dataStartRow);

        const sourceRow = sourceWorksheet.getRow(sourceRowNumber);
        const outputRow = worksheet.getRow(rowNumber);

        if (sourceRow.height) {
          outputRow.height = sourceRow.height;
        }

        outputRow.hidden = sourceRow.hidden;
        outputRow.outlineLevel = sourceRow.outlineLevel || 0;

        sourceColumns.forEach((sourceCol, index) => {
          const sourceCell = sourceRow.getCell(sourceCol);
          const outputCell = outputRow.getCell(index + 1);

          outputCell.style = cloneExcelValue(sourceCell.style || {});

          // Chỉ sao chép nội dung của ba hàng đầu từ mẫu.
          // Hàng 4 trở đi sẽ được điền dữ liệu bệnh nhân.
          outputCell.value = rowNumber <= 3
            ? cloneExcelValue(sourceCell.value)
            : null;

          if (rowNumber >= dataStartRow) {
            outputCell.alignment = {
              ...(outputCell.alignment || {}),
              vertical: "middle",
              wrapText: true,
              horizontal:
                index === 0
                  ? "center"
                  : (sourceCell.alignment?.horizontal || "center")
            };
          }
        });
      }

      // Sao chép các ô gộp của phần tiêu đề từ mẫu.
      // Chỉ giữ merge nằm hoàn toàn trong các cột được giữ lại.
      const columnNumberFromLetters = (letters: string) => {
        let number = 0;

        for (const char of letters.toUpperCase()) {
          number = number * 26 + char.charCodeAt(0) - 64;
        }

        return number;
      };

      const columnLettersFromNumber = (number: number) => {
        let result = "";
        let current = number;

        while (current > 0) {
          const remainder = (current - 1) % 26;
          result = String.fromCharCode(65 + remainder) + result;
          current = Math.floor((current - 1) / 26);
        }

        return result;
      };

      const sourceMerges: string[] =
        (sourceWorksheet as any).model?.merges || [];

      for (const mergeRange of sourceMerges) {
        const match = String(mergeRange).match(
          /^\$?([A-Z]+)\$?(\d+):\$?([A-Z]+)\$?(\d+)$/i
        );

        if (!match) continue;

        const startCol = columnNumberFromLetters(match[1]);
        const startRow = Number(match[2]);
        const endCol = columnNumberFromLetters(match[3]);
        const endRow = Number(match[4]);

        // Chỉ sao chép vùng tiêu đề, không nhân bản merge của hàng dữ liệu.
        // Hàng 2 chứa mã trường; không merge hàng này vì sẽ làm mất key mapping.
        if (startRow !== 1 || endRow !== 1) continue;

        const mappedColumns: number[] = [];

        for (let col = startCol; col <= endCol; col++) {
          const mapped = sourceToOutputColumn.get(col);

          if (mapped === undefined) {
            mappedColumns.length = 0;
            break;
          }

          mappedColumns.push(mapped);
        }

        if (mappedColumns.length === 0) continue;

        // Không giữ merge nếu sau khi loại cột nó không còn liên tục.
        const isContinuous = mappedColumns.every(
          (col, index) =>
            index === 0 || col === mappedColumns[index - 1] + 1
        );

        if (!isContinuous) continue;

        const outputStartCol = mappedColumns[0];
        const outputEndCol = mappedColumns[mappedColumns.length - 1];

        const outputRange =
          `${columnLettersFromNumber(outputStartCol)}${startRow}:` +
          `${columnLettersFromNumber(outputEndCol)}${endRow}`;

        try {
          worksheet.mergeCells(outputRange);
        } catch (mergeError) {
          console.warn(
            "[KSK Excel] Bỏ qua vùng merge không hợp lệ:",
            mergeRange,
            mergeError
          );
        }
      }

      // Đọc mã trường từ hàng 2 sau khi đã ánh xạ cột.
      const fieldKeyRow = worksheet.getRow(2);

      reconciledData.forEach((patient, patientIndex) => {
        const outputRow = worksheet.getRow(dataStartRow + patientIndex);

        for (let col = 1; col <= columnCount; col++) {
          const outputCell = outputRow.getCell(col);

          if (col === 1) {
            outputCell.value = patientIndex + 1;
            continue;
          }

          const key = String(
            fieldKeyRow.getCell(col).value ?? ""
          ).trim();

          // Cột không có mã trường trong mẫu thì để trống.
          if (!key) {
            outputCell.value = "";
            continue;
          }

          const field = patient[key];

          const finalValue =
            field &&
            typeof field === "object" &&
            "final" in field
              ? field.final
              : (
                  typeof field === "string" ||
                  typeof field === "number"
                    ? field
                    : ""
                );

          outputCell.value = sanitizeExcelValue(finalValue ?? "");

          outputCell.alignment = {
            ...(outputCell.alignment || {}),
            vertical: "middle",
            wrapText: true,
            horizontal: col === 1
              ? "center"
              : (outputCell.alignment?.horizontal || "center")
          };
        }

        // Ước lượng chiều cao dòng theo độ dài nội dung.
        let estimatedLines = 1;

        for (let col = 1; col <= columnCount; col++) {
          const cell = outputRow.getCell(col);
          const value = cell.value;

          const textValue =
            value == null
              ? ""
              : (
                  typeof value === "object" && "text" in value
                    ? String((value as any).text)
                    : String(value)
                );

          if (!textValue) continue;

          const width = worksheet.getColumn(col).width || 12;
          const charsPerLine = Math.max(5, Math.floor(width * 1.15));

          const explicitLines = textValue
            .split(/\r?\n/)
            .reduce(
              (sum, part) =>
                sum + Math.max(1, Math.ceil(part.length / charsPerLine)),
              0
            );

          estimatedLines = Math.max(estimatedLines, explicitLines);
        }

        outputRow.height = Math.min(
          90,
          Math.max(30, estimatedLines * 15 + 6)
        );
      });

      // Thiết lập in.
      const lastColumnLetter =
        columnLettersFromNumber(lastOutputColumn);

      worksheet.pageSetup = {
        ...(worksheet.pageSetup || {}),
        orientation: "landscape",
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
        paperSize: worksheet.pageSetup?.paperSize || 8,
        printArea: `A1:${lastColumnLetter}${lastOutputRow}`,
        printTitlesRow: "1:3"
      };

      const outputBuffer = await outputWorkbook.xlsx.writeBuffer();

      const getFieldText = (key: string) => {
        const value = reconciledData
          .map(patient => patient?.[key])
          .map(field =>
            field && typeof field === "object"
              ? (field.final || field.m1 || field.m2)
              : field
          )
          .find(value =>
            typeof value === "string" && value.trim()
          );

        return String(value || "").trim();
      };

      const normalizeFilePart = (value: string) =>
        value
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/đ/gi, "d")
          .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
          .replace(/[^a-zA-Z0-9._ -]/g, " ")
          .replace(/[\s._-]+/g, "_")
          .replace(/^_+|_+$/g, "")
          .slice(0, 70);

      const workplace = normalizeFilePart(
        getFieldText("NOI_LAM_VIEC_HOC_TAP")
      );

      const fileBaseName = workplace || "Ho_so_kham_suc_khoe";
      const fileName = getOutputFileName(`${fileBaseName}_${getDateString()}.xlsx`);

      downloadWorkbook(outputBuffer, fileName);

      setStatus(
        `✅ Đã xuất ${reconciledData.length} hồ sơ người lớn. ` +
        "Đã loại đúng cột E:X, giữ A:D và Y:CY, bảo toàn các vùng gộp tiêu đề hợp lệ."
      );

      return;
    }

    // =========================================================
    // HỌC SINH
    // =========================================================
    const templateResponse = await fetch("/templates/form-hocsinh.xlsx");

    if (!templateResponse.ok) {
      throw new Error(
        "Không tải được mẫu Excel học sinh. Hãy kiểm tra public/templates/form-hocsinh.xlsx."
      );
    }

    // Không dùng ExcelJS cho mẫu học sinh: ExcelJS round-trip làm thay đổi
    // metadata/định dạng của mẫu và khiến Excel phải repair sheet1.xml.
    const workbook = XLSX.read(
      await templateResponse.arrayBuffer(),
      { type: "array", cellStyles: true }
    );

    const worksheet =
      workbook.Sheets["Hoc_sinh"] ||
      workbook.Sheets[workbook.SheetNames[0]];

    if (!worksheet) {
      throw new Error("Mẫu Excel học sinh không có sheet dữ liệu.");
    }

    const cellAddress = (row: number, col: number) =>
      XLSX.utils.encode_cell({ r: row - 1, c: col - 1 });

    const setTextCell = (address: string, value: string | number) => {
      const currentCell = worksheet[address] || {};
      worksheet[address] = {
        ...currentCell,
        t: typeof value === "number" ? "n" : "s",
        v: value
      };
    };

    const dataStartRow = 4;

    reconciledData.forEach((patient, index) => {
      const rowNumber = dataStartRow + index;
      setTextCell(cellAddress(rowNumber, 1), index + 1);

      // Duyệt theo mapping key thực tế ở hàng 2 để không làm mất các cột
      // bổ sung và không làm thay đổi cách ánh xạ động từ mẫu Excel.
      const range = XLSX.utils.decode_range(worksheet["!ref"] || "A1:A1");
      for (let col = 2; col <= range.e.c + 1; col++) {
        const keyCell = worksheet[cellAddress(2, col)];
        const key = String(keyCell?.v ?? "").trim();

        if (!key) {
          setTextCell(cellAddress(rowNumber, col), "");
          continue;
        }

        const field = patient[key];

        // Ưu tiên giá trị đã đối chiếu; nếu dữ liệu cũ chưa có final
        // thì vẫn lấy được kết quả từ M1/M2.
        const value =
          field && typeof field === "object"
            ? (field.final || field.m1 || field.m2 || "")
            : (
                typeof field === "string" ||
                typeof field === "number"
                  ? field
                  : ""
              );

        setTextCell(
          cellAddress(rowNumber, col),
          sanitizeExcelValue(value == null ? "" : String(value))
        );
      }
    });

    const outputBuffer = XLSX.write(workbook, {
      bookType: "xlsx",
      type: "array",
      cellStyles: true
    });

    const fileName = getOutputFileName(
      `Ho_so_kham_suc_khoe_hoc_sinh_${getDateString()}.xlsx`
    );

    downloadWorkbook(outputBuffer, fileName);

    setStatus(
      `✅ Đã xuất ${reconciledData.length} hồ sơ học sinh theo mẫu Excel có ${XLSX.utils.decode_range(worksheet["!ref"] || "A1:A1").e.c} cột dữ liệu.`
    );

  } catch (error: any) {
    console.error("[KSK Excel Export Error]", error);

    setStatus(
      `❌ Không thể xuất Excel: ${
        error?.message || "Lỗi không xác định"
      }`
    );
  }
}

  const isWorkspaceReady = reconciledData.length > 0;
  const currentPatientData = isWorkspaceReady ? reconciledData[patientIndex] : null;
  const currentImageUrl = allPdfPages[globalImageIndex]?.displayBase64 || "";
  const patientName = (docType === "STUDENT" ? (currentPatientData?.fullName?.final || currentPatientData?.fullName?.m1) : (currentPatientData?.HO_TEN?.final || currentPatientData?.HO_TEN?.m1)) || `Hồ sơ #${patientIndex + 1}`;

  return (
    <div style={{ width: "78vw", maxWidth: "1600px", boxSizing: "border-box", padding: "20px", fontFamily: "sans-serif", marginInline: "auto" }}>
      
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "20px" }}>
        <h2>Hệ Thống Bóc Tách Hồ Sơ Hàng Loạt</h2>
        <div style={{ display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" }}>
          <label style={{ cursor: "pointer", background: "#3b82f6", color: "white", padding: "10px 20px", borderRadius: "8px", display: "flex", alignItems: "center", gap: "8px" }}>
            <Upload size={18} /> Chọn file PDF
            <input type="file" accept="application/pdf" onChange={handleFileUpload} style={{ display: "none" }} />
          </label>
          
          {allPdfPages.length > 0 && !isWorkspaceReady && (
            <button 
              onClick={runDualAI} 
              disabled={loading} 
              style={{ background: loading ? "#9ca3af" : "#10b981", color: "white", padding: "10px 20px", borderRadius: "8px", fontWeight: "bold", border: "none", cursor: loading ? "not-allowed" : "pointer" }}
            >
              {loading ? "⏳ AI Đang Xử Lý..." : `🚀 Chạy Dual AI (${allPdfPages.length} trang)`}
            </button>
          )}

          {isWorkspaceReady && (
            <button 
              onClick={exportToExcel} 
              disabled={totalConflicts > 0}
              style={{ 
                background: totalConflicts > 0 ? "#d1d5db" : "#f59e0b", 
                color: totalConflicts > 0 ? "#6b7280" : "white", 
                padding: "10px 20px", borderRadius: "8px", border: "none", 
                cursor: totalConflicts > 0 ? "not-allowed" : "pointer", 
                display: "flex", alignItems: "center", gap: "8px", fontWeight: "bold"
              }}
            >
              <FileDown size={18} /> 
              {totalConflicts > 0 ? `Sửa nốt ${totalConflicts} lỗi để Xuất` : "Xuất Excel"}
            </button>
          )}
        </div>
      </div>

      <div style={{ marginBottom: "20px", padding: "10px", background: "#f3f4f6", borderRadius: "8px" }}>
        <strong>Trạng thái: </strong> {status || "Chưa có file nào được tải lên."}
      </div>

      {pendingDocFile && (
        <div style={{ marginBottom: "20px", padding: "14px", border: "1px solid #f59e0b", background: "#fffbeb", borderRadius: "8px" }}>
          <strong>Chưa xác định được loại biểu mẫu</strong>
          <p style={{ margin: "8px 0 12px" }}>PDF: {pendingDocFile.name}. Vui lòng xác nhận để hệ thống áp dụng đúng quy tắc phân đoạn.</p>
          <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
            <button onClick={() => confirmPendingDocType("ADULT_18")} disabled={loading} style={{ padding: "9px 14px", border: 0, borderRadius: "6px", background: "#2563eb", color: "white", cursor: "pointer" }}>Hồ sơ người lớn</button>
            <button onClick={() => confirmPendingDocType("STUDENT")} disabled={loading} style={{ padding: "9px 14px", border: 0, borderRadius: "6px", background: "#059669", color: "white", cursor: "pointer" }}>Hồ sơ học sinh</button>
            <button onClick={() => setPendingDocFile(null)} disabled={loading} style={{ padding: "9px 14px", border: "1px solid #d1d5db", borderRadius: "6px", background: "white", cursor: "pointer" }}>Hủy</button>
          </div>
        </div>
      )}

      {loading && (
        <div style={{ marginTop: "-10px", marginBottom: "20px", padding: "10px 12px", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", color: "#1e40af", fontSize: "14px" }}>
          <strong>⏳ Tác vụ đang chạy.</strong> Bạn có thể chuyển sang tab Google hoặc tab khác để làm việc. {isTabHidden ? "Tab xử lý hiện đang ở chế độ nền." : "Khi chuyển tab, tiêu đề tab sẽ đổi thành ‘Đang chạy nền’."} Vui lòng không đóng tab này hoặc đóng trình duyệt cho đến khi hoàn tất.
        </div>
      )}

      {isWorkspaceReady && currentPatientData && (
        <div style={{ display: "flex", gap: "20px", height: "80vh", width: "100%", minWidth: 0, alignItems: "stretch" }}>
          
          {/* CỘT 1: DANH SÁCH */}
          <div style={{ width: "250px", background: "#fff", border: "1px solid #e5e7eb", borderRadius: "8px", overflowY: "auto" }}>
            <h3 style={{ padding: "15px", margin: 0, borderBottom: "1px solid #e5e7eb", background: "#f9fafb" }}>
              Danh sách ({reconciledData.length})
            </h3>
            {reconciledData.map((p, idx) => {
              const name = docType === "STUDENT"
                ? (p.fullName?.final || p.fullName?.m1 || `Học sinh #${idx + 1}`)
                : (p.HO_TEN?.final || p.HO_TEN?.m1 || `Bệnh nhân #${idx + 1}`);
              // Trạng thái biểu tượng phải dùng đúng cùng tiêu chí với totalConflicts/nút Xuất Excel:
              // chỉ tính các trường thực sự hiển thị và cần người dùng xử lý.
              // Trước đây đoạn này tính cả trường hành chính/metadata bị ẩn, khiến người dùng
              // đã xử lý hết phần khám nhưng biểu tượng vẫn báo đỏ.
              const unresolvedClinicalFields = Object.keys(p || {}).filter(k =>
                k !== "_id" &&
                k !== "patientImages" &&
                k !== "_groupingWarning" &&
                (docType !== "ADULT_18" || ADULT_CLINICAL_FIELD_SET.has(k)) &&
                (p[k]?.status === "DISAGREED" || p[k]?.status === "PARTIAL")
              );
              const hasConflict = unresolvedClinicalFields.length > 0;
              const hasModelWarning = Boolean(p._groupingWarning);

              return (
                <div
                  key={p._id}
                  onClick={() => {
                    setPatientIndex(idx);
                    const firstPatientPage = p.patientImages?.[0];
                    if (firstPatientPage) {
                      const firstImageIndex = allPdfPages.findIndex(
                        page => page.pageNumber === firstPatientPage.pageNumber
                      );
                      if (firstImageIndex >= 0) changeGlobalPage(firstImageIndex);
                    }
                  }}
                  style={{
                    padding: "12px 10px", cursor: "pointer", borderBottom: "1px solid #f3f4f6",
                    background: patientIndex === idx ? "#eff6ff" : "transparent",
                    borderLeft: patientIndex === idx ? "4px solid #3b82f6" : "4px solid transparent",
                    display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px"
                  }}
                >
                  <span style={{ fontWeight: patientIndex === idx ? "bold" : "normal", fontSize: "14px", flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>{name}</span>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                    {hasConflict ? (
                      <span title={`${unresolvedClinicalFields.length} trường khám chưa được xác nhận`}>
                        <AlertTriangle size={16} color="#ef4444" />
                      </span>
                    ) : hasModelWarning ? (
                      <span title="Một model chưa trả kết quả cho hồ sơ này; cần kiểm tra riêng">
                        <AlertTriangle size={16} color="#f59e0b" />
                      </span>
                    ) : (
                      <span title="Đã xử lý hết các trường cần đối chiếu">
                        <CheckCircle size={16} color="#10b981" />
                      </span>
                    )}
                    <button
                      type="button"
                      title={`Xóa hồ sơ ${name}`}
                      aria-label={`Xóa hồ sơ ${name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setPendingDeleteId(p._id);
                      }}
                      style={{
                        display: "inline-flex", alignItems: "center", justifyContent: "center",
                        width: "30px", height: "30px", border: "1px solid #fecaca",
                        borderRadius: "6px", background: "#fff", color: "#dc2626", cursor: "pointer"
                      }}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* CỘT 2: TRÌNH XEM ẢNH TOÀN CỤC */}
          <div style={{ flex: 1, minWidth: 0, background: "#f9fafb", borderRadius: "8px", border: "1px solid #e5e7eb", display: "flex", flexDirection: "column", overflow: "hidden" }}>
            
            <div style={{ padding: "10px", display: "flex", justifyContent: "space-between", alignItems: "center", background: "#fff", borderBottom: "1px solid #e5e7eb" }}>
              <div>
                <button 
                  onClick={() => changeGlobalPage(Math.max(0, globalImageIndex - 1))}
                  disabled={globalImageIndex === 0}
                  style={{ padding: "8px 12px", cursor: globalImageIndex === 0 ? "not-allowed" : "pointer" }}
                >
                  <ArrowLeft size={16} />
                </button>
                <strong style={{ margin: "0 15px" }}>Trang {allPdfPages[globalImageIndex]?.pageNumber ?? globalImageIndex + 1} (ảnh {globalImageIndex + 1}/{allPdfPages.length})</strong>
                <button 
                  onClick={() => changeGlobalPage(Math.min(allPdfPages.length - 1, globalImageIndex + 1))}
                  disabled={globalImageIndex === allPdfPages.length - 1}
                  style={{ padding: "8px 12px", cursor: globalImageIndex === allPdfPages.length - 1 ? "not-allowed" : "pointer" }}
                >
                  <ArrowRight size={16} />
                </button>
              </div>

              <div style={{ display: "flex", gap: "5px", alignItems: "center" }}>
                <button onClick={handleZoomOut} style={{ padding: "6px 12px", cursor: "pointer", borderRadius: "6px", border: "1px solid #d1d5db" }}>➖</button>
                <button onClick={handleResetZoom} style={{ padding: "6px 12px", cursor: "pointer", borderRadius: "6px", border: "1px solid #d1d5db", minWidth: "60px" }}>
                  {Math.round(zoom * 100)}%
                </button>
                <button onClick={handleZoomIn} style={{ padding: "6px 12px", cursor: "pointer", borderRadius: "6px", border: "1px solid #d1d5db" }}>➕</button>
              </div>
            </div>
            
            <div 
              style={{ 
                flex: 1, 
                position: "relative",
                overflow: "hidden", 
                cursor: isDragging ? "grabbing" : "grab",
                background: "#e5e7eb"
              }}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={handleMouseUp}
              onWheel={handleWheel}
            >
               {currentImageUrl ? (
                 <img 
                   src={currentImageUrl} 
                   alt="PDF Page" 
                   draggable={false}
                   style={{ 
                     position: "absolute",
                     transform: `translate(${position.x}px, ${position.y}px) scale(${zoom})`,
                     transformOrigin: "center center",
                     transition: isDragging ? "none" : "transform 0.1s ease-out",
                     width: "auto",
                     maxWidth: "100%",
                     maxHeight: "100%",
                     height: "auto",
                     objectFit: "contain",
                     left: 0, right: 0, top: 0, bottom: 0, margin: "auto",
                     pointerEvents: "none"
                   }} 
                 />
               ) : (
                 <div style={{ display: "flex", justifyContent: "center", alignItems: "center", height: "100%", color: "gray" }}>Không tìm thấy ảnh</div>
               )}
            </div>
          </div>

          {/* CỘT 3: FORM CHỈNH SỬA THÔNG MINH */}
          <div style={{ width: "450px", minWidth: 0, background: "#fff", border: "1px solid #e5e7eb", borderRadius: "8px", display: "flex", flexDirection: "column" }}>
             <h3 style={{ padding: "15px", margin: 0, borderBottom: "1px solid #e5e7eb", background: "#f9fafb", color: "#1f2937" }}>
               Chi tiết: {patientName}
             </h3>
             <div style={{ padding: "10px 15px", borderBottom: "1px solid #e5e7eb", background: "#fff", display: "flex", gap: "8px", flexWrap: "wrap" }}>
               <button
                 type="button"
                 onClick={() => handleSelectModelForPatient("m1")}
                 style={{ flex: 1, minWidth: "150px", padding: "8px 10px", border: "1px solid #93c5fd", borderRadius: "6px", background: "#eff6ff", color: "#1d4ed8", cursor: "pointer", fontWeight: "bold" }}
               >
                 Chọn kết quả M1 cho hồ sơ này
               </button>
               <button
                 type="button"
                 onClick={() => handleSelectModelForPatient("m2")}
                 style={{ flex: 1, minWidth: "150px", padding: "8px 10px", border: "1px solid #a5b4fc", borderRadius: "6px", background: "#eef2ff", color: "#4338ca", cursor: "pointer", fontWeight: "bold" }}
               >
                 Chọn kết quả M2 cho hồ sơ này
               </button>
             </div>
             <div 
               ref={formScrollRef} 
               style={{ flex: 1, overflowY: "auto", padding: "15px", display: "flex", flexDirection: "column", gap: "15px" }}
             >
               {Array.from(new Set([
                 ...Object.keys(currentPatientData || {}),
                 "SO_CCCD", "NGAYCAP_CCCD", "NOICAP_CCCD"
               ])).map(key => {
                 if (key === "_id" || key === "patientImages" || key === "_groupingWarning") return null;
                 if (docType === "ADULT_18" && (ADMINISTRATIVE_FIELDS.has(key) || !ADULT_CLINICAL_FIELD_SET.has(key))) return null;
                 const field = currentPatientData[key] || { m1: "", m2: "", final: "", status: "PARTIAL" };
                 const isAgreed = field?.status === "AGREED";
                 const isPartial = field?.status === "PARTIAL";

                 return (
                   <div key={key} style={{ 
                     background: isAgreed ? "transparent" : (isPartial ? "#fffbeb" : "#fef2f2"),
                     padding: isAgreed ? "0" : "12px", 
                     borderRadius: "8px",
                     border: isAgreed ? "none" : (isPartial ? "1px solid #fbbf24" : "1px solid #fca5a5")
                   }}>
                     <label style={{ display: "flex", justifyContent: "space-between", fontSize: "12px", fontWeight: "bold", color: "#4b5563", marginBottom: "8px" }}>
                       {docType === "STUDENT" ? (STUDENT_FIELD_LABELS[key] || key) : ({ SO_CCCD: "Số CCCD", NGAYCAP_CCCD: "Ngày cấp CCCD", NOICAP_CCCD: "Nơi cấp CCCD" } as Record<string, string>)[key] || key}
                       {!isAgreed && (
                         <span style={{ color: isPartial ? "#b45309" : "#ef4444", fontSize: "11px", fontWeight: "bold" }}>
                           {isPartial ? "Thiếu model" : "Bất đồng"}
                         </span>
                       )}
                     </label>
                     
                     {!isAgreed && (
                       <div style={{ display: "flex", gap: "8px", marginBottom: "10px" }}>
                         <button 
                            onClick={() => handleFieldChange(key, field.m1, true)}
                            style={{ flex: 1, padding: "8px", fontSize: "12px", background: "#dbeafe", color: "#1e3a8a", border: "1px solid #bfdbfe", borderRadius: "6px", cursor: "pointer", textAlign: "left" }}
                         >
                           <strong>M1:</strong> {field?.m1 || "(Trống)"}
                         </button>
                         <button 
                            onClick={() => handleFieldChange(key, field.m2, true)}
                            style={{ flex: 1, padding: "8px", fontSize: "12px", background: "#e0e7ff", color: "#3730a3", border: "1px solid #c7d2fe", borderRadius: "6px", cursor: "pointer", textAlign: "left" }}
                         >
                           <strong>M2:</strong> {field?.m2 || "(Trống)"}
                         </button>
                       </div>
                     )}

                     <textarea
                        value={field?.final || ""}
                        onChange={(e) => handleFieldChange(key, e.target.value)}
                        onBlur={(e) => handleFieldChange(key, e.target.value, true)}
                        placeholder="Hoặc tự nhập vào đây..."
                        style={{
                          width: "100%", padding: "10px", 
                          border: `1px solid ${isAgreed ? "#d1d5db" : "#f87171"}`, 
                          borderRadius: "6px", minHeight: "40px", fontSize: "14px", resize: "vertical"
                        }}
                      />
                   </div>
                 );
               })}
             </div>
          </div>

        </div>
      )}

      {/* Hộp thoại xác nhận xóa hồ sơ */}
      {pendingDeleteId !== null && (() => {
        const patientToDelete = reconciledData.find(p => p._id === pendingDeleteId);
        const deleteName = docType === "STUDENT"
          ? (patientToDelete?.fullName?.final || patientToDelete?.fullName?.m1 || "Học sinh chưa rõ tên")
          : (patientToDelete?.HO_TEN?.final || patientToDelete?.HO_TEN?.m1 || "Bệnh nhân chưa rõ tên");
        return (
          <div
            onClick={() => setPendingDeleteId(null)}
            style={{
              position: "fixed", inset: 0, zIndex: 1000, background: "rgba(15, 23, 42, 0.55)",
              display: "flex", alignItems: "center", justifyContent: "center", padding: "20px"
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="delete-patient-title"
              onClick={(e) => e.stopPropagation()}
              style={{
                width: "100%", maxWidth: "420px", background: "#fff", borderRadius: "12px",
                padding: "24px", boxShadow: "0 20px 50px rgba(0,0,0,0.25)"
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "12px" }}>
                <div style={{
                  width: "40px", height: "40px", borderRadius: "50%", background: "#fee2e2",
                  color: "#dc2626", display: "flex", alignItems: "center", justifyContent: "center"
                }}>
                  <Trash2 size={20} />
                </div>
                <h3 id="delete-patient-title" style={{ margin: 0, fontSize: "18px", color: "#111827" }}>Xác nhận xóa hồ sơ</h3>
                <button
                  type="button"
                  aria-label="Đóng"
                  onClick={() => setPendingDeleteId(null)}
                  style={{ marginLeft: "auto", border: "none", background: "transparent", color: "#6b7280", cursor: "pointer" }}
                >
                  <X size={20} />
                </button>
              </div>
              <p style={{ color: "#374151", lineHeight: 1.5, margin: "0 0 8px" }}>
                Bạn có chắc chắn muốn xóa hồ sơ của:
              </p>
              <p style={{ fontWeight: "bold", color: "#111827", overflowWrap: "anywhere", margin: "0 0 18px" }}>
                {deleteName}?
              </p>
              <p style={{ color: "#b91c1c", fontSize: "13px", margin: "0 0 22px" }}>
                Hồ sơ này sẽ bị xóa khỏi danh sách và dữ liệu đã lưu trên trình duyệt. Thao tác này không thể hoàn tác.
              </p>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                <button
                  type="button"
                  onClick={() => setPendingDeleteId(null)}
                  style={{
                    padding: "9px 16px", border: "1px solid #d1d5db", borderRadius: "7px",
                    background: "#fff", color: "#374151", cursor: "pointer", fontWeight: 600
                  }}
                >
                  Hủy
                </button>
                <button
                  type="button"
                  onClick={confirmDeletePatient}
                  style={{
                    padding: "9px 16px", border: "none", borderRadius: "7px",
                    background: "#dc2626", color: "#fff", cursor: "pointer", fontWeight: 600
                  }}
                >
                  Xóa hồ sơ
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
