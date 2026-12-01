"use client";

import React, { useState, useMemo, useEffect, useRef } from "react";
import * as XLSX from "xlsx";
import { Upload, FileDown, CheckCircle, AlertTriangle, ArrowRight, ArrowLeft, Trash2, X } from "lucide-react";
import { extractAndFilterPages, ValidPage } from "../lib/pdfProcessor";
import { set, get, del } from 'idb-keyval';

interface FieldData {
  m1: string;
  m2: string;
  final: string;
  status: "AGREED" | "DISAGREED";
}

interface PatientData {
  _id: number;
  patientImages: ValidPage[];
  [key: string]: any;
}

// Các trường E:X trong biểu mẫu là thông tin hành chính; giữ nội bộ để nhận diện
// và đối chiếu bệnh nhân nhưng không hiển thị trong phần khám và không xuất Excel.
const ADMINISTRATIVE_FIELDS = new Set([
  "HO_TEN", "GIOI_TINH", "NGAY_SINH", "MA_DAN_TOC", "SO_CCCD", "NGAYCAP_CCCD",
  "NOICAP_CCCD", "MATINH_CU_TRU", "MAXA_CU_TRU", "DIA_CHI", "MA_NGHE_NGHIEP",
  "NHOM_MAU", "DOI_TUONG", "NGUON_CHI_TRA", "NOI_LAM_VIEC_HOC_TAP", "DIEN_THOAI",
  "LY_DO_VV", "MA_LOAI_KCB"
]);

// Thứ tự các trường lâm sàng lấy theo đúng các cột Y:CY của file Excel mẫu.
const ADULT_CLINICAL_FIELD_ORDER = [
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

export default function OCRPage() {
  const [allPdfPages, setAllPdfPages] = useState<ValidPage[]>([]);
  const [reconciledData, setReconciledData] = useState<PatientData[]>([]);
  const [docType, setDocType] = useState("ADULT_18");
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

        const savedData = await get('saved_reconciled_data');
        if (savedData && savedData.length > 0) {
          setReconciledData(savedData);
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

    const uploadStartedAt = Date.now();
    setLoading(true);
    setStatus(`Đang bóc tách và nén ảnh từ file ${file.name}...`);
    setAllPdfPages([]);
    setReconciledData([]);
    setPatientIndex(0);
    setGlobalImageIndex(0);

    try {
      // Xóa sạch bộ nhớ cũ khi tải file mới lên
      await del('saved_pdf_pages');
      await del('saved_reconciled_data');

      const extractStartedAt = Date.now();
      const result: ValidPage[][] = await extractAndFilterPages(file, (processed, total) => {
        setStatus(`Đang bóc tách và nén ảnh: ${processed}/${total} trang PDF...`);
      });
      const extractMs = Date.now() - extractStartedAt;
      const flatPages: ValidPage[] = result.flat();

      setAllPdfPages(flatPages);

      // Phân biệt thời gian bóc tách với thời gian lưu cache để dễ nhận ra nút thắt.
      setStatus(`Đã bóc tách ${flatPages.length} trang có dữ liệu. Đang lưu phiên làm việc...`);
      const cacheStartedAt = Date.now();
      await set('saved_pdf_pages', flatPages);
      const cacheSaveMs = Date.now() - cacheStartedAt;
      const uploadTotalMs = Date.now() - uploadStartedAt;
      uploadPreparationMsRef.current = uploadTotalMs;
      console.groupCollapsed("[KSK Performance] Upload and PDF preparation");
      console.table([
        { stage: "PDF extraction/render/OCR/image encoding", durationMs: extractMs },
        { stage: "IndexedDB cache save", durationMs: cacheSaveMs },
        { stage: "Total upload preparation", durationMs: uploadTotalMs },
        { stage: "Pages retained", durationMs: flatPages.length }
      ]);
      console.groupEnd();

      setStatus(`✅ Đã xử lý xong. Lọc được ${flatPages.length} trang có dữ liệu (${(uploadTotalMs / 1000).toFixed(1)} giây).`);
    } catch (error: any) {
      setStatus(`❌ Lỗi đọc PDF: ${error.message}`);
    } finally {
      setLoading(false);
    }
  }

  // --- 4. HÀM GỌI API ---
  async function fetchWithRetry(
    modelId: string,
    pages: ValidPage[],
    retries = 3,
    patientRanges?: Array<{ segment_index: number; page_start: number; page_end: number }>
  ): Promise<any> {
    const requestStartedAt = Date.now();
    const aiPayload = pages.map(p => ({ pageNumber: p.pageNumber, base64: p.base64 }));

    for (let i = 0; i < retries; i++) {
      try {
        const res = await fetch("/api/extract", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ modelId, pages: aiPayload, docType, patientRanges }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Lỗi API");
        console.info("[KSK Performance] Gemini request", {
          model: modelId,
          pages: pages.length,
          attempt: i + 1,
          clientRoundTripMs: Date.now() - requestStartedAt,
          serverMetrics: data.performance || null
        });
        return data;
      } catch (err: any) {
        if (i === retries - 1) throw err;
        console.warn(`Lần ${i + 1} lỗi với ${modelId}, thử lại...`);
        await new Promise(r => setTimeout(r, 2000));
      }
    }
    throw new Error(`Không gọi được ${modelId} sau ${retries} lần thử.`);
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
      // Giới hạn Gemini hiện tại: tối đa 15 trang khám cho mỗi hồ sơ.
      // Không tăng giới hạn để che lỗi phân đoạn; trang xét nghiệm đã được
      // loại ở pdfProcessor trước khi đếm số trang gửi AI.
      const MAX_AI_PAGES_PER_PATIENT = 15;
      const BATCH_SIZE = MAX_AI_PAGES_PER_PATIENT;
      const allM1Patients: any[] = [];
      const allM2Patients: any[] = [];
      let adultRanges: Array<{ id: number; start: number; end: number }> = [];
      let skippedIncompleteNotice = "";

      
if (docType === "ADULT_18") {
  const starts = allPdfPages
    .map((page, index) =>
      page.documentMarker === "PATIENT_START" ? index : -1
    )
    .filter(index => index >= 0);

  if (starts.length === 0) {
    // Không in nguyên văn OCR đầu trang vì có thể chứa họ tên và dữ liệu cá nhân.
    // Chi tiết nhận diện từng trang được ghi an toàn tại [KSK Header Marker].
    console.error(
      "[KSK Header OCR Debug] Không tìm thấy PATIENT_START.",
      allPdfPages
        .filter(page => String(page.headerText || "").trim())
        .slice(0, 12)
        .map(page => ({
          page: page.pageNumber,
          hasHeaderText: true,
          headerOcrChars: String(page.headerText || "").length,
          marker: page.documentMarker || "NONE"
        }))
    );
    throw new Error(
      "OCR đã xử lý vùng đầu trang nhưng chưa gắn được PATIENT_START. Hãy kiểm tra các dòng [KSK Header Marker] để xem trang nào đang bị phân loại NONE hoặc LAB_START."
    );
  }

  const leadingPagesNotice = starts[0] > 0
    ? ` Đã tự động bỏ qua các trang đầu file trước trang PDF ${allPdfPages[starts[0]].pageNumber} vì chưa có dấu bắt đầu hồ sơ.`
    : "";

  const skippedIncompleteRanges: Array<{
    id: number;
    start: number;
    reason: string;
  }> = [];

  const detectedRanges = starts.map((start, id) => {
    const nextStart = starts[id + 1] ?? allPdfPages.length;

    // Hồ sơ trung gian: điểm kết thúc chính xác là trang ngay trước
    // PATIENT_START tiếp theo. Không phụ thuộc OCR patientEnd.
    if (id < starts.length - 1) {
      return { id, start, end: nextStart - 1 };
    }

    // Hồ sơ cuối file không có PATIENT_START kế tiếp nên vẫn cần
    // kiểm tra bảo thủ bằng dấu hiệu trang kết luận.
    const labIndex = allPdfPages.findIndex((page, index) =>
      index >= start &&
      index < nextStart &&
      page.documentMarker === "LAB_START"
    );

    let patientEndIndex = -1;

    if (labIndex >= 0) {
      patientEndIndex = allPdfPages.findIndex((page, index) =>
        index > labIndex &&
        index < nextStart &&
        page.patientEnd === true
      );
    }

    if (patientEndIndex < 0) {
      patientEndIndex = allPdfPages.findIndex((page, index) =>
        index >= start &&
        index < nextStart &&
        page.patientEnd === true
      );
    }

    if (patientEndIndex < 0) {
      skippedIncompleteRanges.push({
        id,
        start,
        reason: labIndex >= 0
          ? "hồ sơ cuối file chưa nhận diện được trang kết luận sau phiếu xét nghiệm"
          : "hồ sơ cuối file chưa nhận diện được trang kết luận cuối cùng của bác sĩ"
      });
      return null;
    }

    return { id, start, end: patientEndIndex };
  });

  adultRanges = detectedRanges.filter(
    (
      range
    ): range is { id: number; start: number; end: number } =>
      range !== null
  );

  const skippedStartPages = skippedIncompleteRanges.map(
    item => allPdfPages[item.start].pageNumber
  );

  skippedIncompleteNotice = skippedStartPages.length > 0
    ? ` Đã bỏ qua ${skippedStartPages.length} hồ sơ cuối file chưa xác định chắc chắn được trang kết luận (bắt đầu tại trang PDF ${skippedStartPages.slice(0, 10).join(", ")}${skippedStartPages.length > 10 ? ` và ${skippedStartPages.length - 10} hồ sơ khác` : ""}).`
    : "";

  if (adultRanges.length === 0) {
    const reasonDetails = skippedIncompleteRanges
      .slice(0, 5)
      .map(item =>
        `trang PDF ${allPdfPages[item.start].pageNumber}: ${item.reason}`
      )
      .join("; ");

    throw new Error(
      `Không xác định được phạm vi phiếu khám nào đủ tin cậy để gửi AI. Các hồ sơ trước hồ sơ cuối đã được phân ranh giới bằng PATIENT_START kế tiếp; hồ sơ cuối cần có dấu hiệu kết luận để tránh gửi một hồ sơ bị cắt cụt.${reasonDetails ? ` Chi tiết: ${reasonDetails}.` : " Vui lòng kiểm tra lại PDF."}`
    );
  }

  /*
   * Tạo danh sách trang thực sự gửi Gemini.
   * Các trang có isLabPage=true sẽ bị loại.
   * Trang kết luận sau xét nghiệm vẫn được giữ lại.
   */
  const getPatientAiPages = (range: {
    id: number;
    start: number;
    end: number;
  }): ValidPage[] => {
    return allPdfPages
      .slice(range.start, range.end + 1)
      .filter(page => page.isLabPage !== true);
  };

  // Không cắt đôi một bệnh nhân ở giới hạn 15 trang.
  for (const range of adultRanges) {
    const aiPages = getPatientAiPages(range);

    if (aiPages.length === 0) {
      throw new Error(
        `Hồ sơ bắt đầu ở trang PDF ${allPdfPages[range.start].pageNumber} không còn trang khám hợp lệ sau khi loại phiếu xét nghiệm.`
      );
    }

    console.info("[KSK AI Page Count]", {
      patientStartPage: allPdfPages[range.start].pageNumber,
      segmentPageCount: range.end - range.start + 1,
      excludedLabPages: range.end - range.start + 1 - aiPages.length,
      aiPageCount: aiPages.length,
      maxAllowed: MAX_AI_PAGES_PER_PATIENT
    });

    if (aiPages.length > MAX_AI_PAGES_PER_PATIENT) {
      throw new Error(
        `Hồ sơ bắt đầu ở trang PDF ${allPdfPages[range.start].pageNumber} có ${aiPages.length} trang khám cần gửi AI sau khi loại ${range.end - range.start + 1 - aiPages.length} trang xét nghiệm, vượt giới hạn ${MAX_AI_PAGES_PER_PATIENT} trang. Hãy kiểm tra [KSK Segmentation] và [KSK AI Page Count]; hệ thống không tự cắt hồ sơ để tránh mất ngữ cảnh.`
      );
    }
  }

  let cursor = 0;
  let batchNumber = 0;

  while (cursor < adultRanges.length) {
    let lastRangeIndex = cursor;
    let pageCount = 0;

    while (lastRangeIndex < adultRanges.length) {
      const candidate = adultRanges[lastRangeIndex];
      const candidateLength = getPatientAiPages(candidate).length;

      if (pageCount + candidateLength > BATCH_SIZE) break;

      pageCount += candidateLength;
      lastRangeIndex++;
    }

    // Luôn có ít nhất một bệnh nhân trong batch vì đã kiểm tra
    // số trang từng bệnh nhân không vượt quá BATCH_SIZE.
    if (lastRangeIndex === cursor) {
      throw new Error("Không thể tạo lô gửi AI hợp lệ.");
    }

    const batchRanges = adultRanges.slice(cursor, lastRangeIndex);

    const batchPages: ValidPage[] = [];

    const requestRanges = batchRanges.map(range => {
      const patientPages = getPatientAiPages(range);

      const localStart = batchPages.length;
      batchPages.push(...patientPages);

      return {
        segment_index: range.id,
        page_start: localStart,
        page_end: localStart + patientPages.length - 1
      };
    });

    if (batchPages.length === 0 || batchPages.length > BATCH_SIZE) {
      throw new Error(
        "Lô gửi AI không hợp lệ sau khi loại các trang phiếu xét nghiệm."
      );
    }

    batchNumber++;

    setStatus(
      `🧠 Đang gửi đợt ${batchNumber} — ${batchRanges.length} hồ sơ, ${batchPages.length}/15 trang khám cho M1 và M2 (đã loại trang xét nghiệm)...${batchNumber === 1 ? leadingPagesNotice + skippedIncompleteNotice : ""}`
    );

    const batchStartedAt = Date.now();

    // Hai model nhận chính xác cùng một danh sách ảnh.
    // Không dùng kết quả model này để thay thế model còn lại.
    const [res1, res2] = await Promise.all([
      fetchWithRetry("MODEL_1", batchPages, 3, requestRanges),
      fetchWithRetry("MODEL_2", batchPages, 3, requestRanges)
    ]);

    console.info("[KSK Performance] Dual AI batch completed", {
      batch: batchNumber,
      patients: batchRanges.length,
      pages: batchPages.length,
      wallTimeMs: Date.now() - batchStartedAt
    });

    const attachAuthoritativeRanges = (
      patients: any[],
      model: string
    ) => {
      const mapped = new Map<number, any>();

      (Array.isArray(patients) ? patients : []).forEach(patient => {
        const segmentId = Number(patient.segment_index);

        const range = adultRanges.find(
          item => item.id === segmentId
        );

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

    const mappedM1 = attachAuthoritativeRanges(
      res1.patients,
      "M1"
    );

    const mappedM2 = attachAuthoritativeRanges(
      res2.patients,
      "M2"
    );

    for (const range of batchRanges) {
      const p1 = mappedM1.get(range.id);
      const p2 = mappedM2.get(range.id);

      if (p1) allM1Patients.push(p1);
      if (p2) allM2Patients.push(p2);
    }

    cursor = lastRangeIndex;
  }
      } else {
        // Giữ nguyên luồng chia lô AI cũ cho loại hồ sơ học sinh.
        const totalBatches = Math.ceil(allPdfPages.length / BATCH_SIZE);
        const toValidPage = (value: any, fallback: number) => {
          const n = Number(value);
          return Number.isInteger(n) && n >= 0 ? n : fallback;
        };
        for (let offset = 0; offset < allPdfPages.length; offset += BATCH_SIZE) {
          const currentBatch = Math.floor(offset / BATCH_SIZE) + 1;
          setStatus(`🧠 Đang gửi AI xử lý đợt ${currentBatch}/${totalBatches}...`);
          const batchPages = allPdfPages.slice(offset, offset + BATCH_SIZE);
          const batchStartedAt = Date.now();
          const [res1, res2] = await Promise.all([
            fetchWithRetry("MODEL_1", batchPages, 3),
            fetchWithRetry("MODEL_2", batchPages, 3)
          ]);
          console.info("[KSK Performance] Dual AI batch completed", {
            batch: currentBatch,
            pages: batchPages.length,
            wallTimeMs: Date.now() - batchStartedAt
          });
          const adjustRanges = (patients: any[], model: string) => (Array.isArray(patients) ? patients : [])
            .map((p: any) => {
              const localStart = toValidPage(p.page_start, -1);
              const localEnd = toValidPage(p.page_end, -1);
              if (localStart < 0 || localEnd < localStart || localStart >= batchPages.length) return null;
              return { ...p, page_start: localStart + offset, page_end: Math.min(localEnd, batchPages.length - 1) + offset, _sourceModel: model };
            })
            .filter(Boolean);
          allM1Patients.push(...adjustRanges(res1.patients, "M1"));
          allM2Patients.push(...adjustRanges(res2.patients, "M2"));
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

      if (docType === "ADULT_18") {
        // Ghép theo segment_index do OCR xác định, không dùng tên bệnh nhân làm khóa.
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
          // Luôn tạo đủ các trường lâm sàng của mẫu, kể cả khi cả hai model không trả về giá trị;
          // các ô thiếu dữ liệu sẽ để trống chứ không tự bịa nội dung.
          allKeys = Array.from(new Set([...ADULT_CLINICAL_FIELD_ORDER, ...allKeys]));
          const fieldOrder = new Map(ADULT_CLINICAL_FIELD_ORDER.map((key, index) => [key, index]));
          allKeys.sort((a, b) => (fieldOrder.get(a) ?? 10000) - (fieldOrder.get(b) ?? 10000));
        }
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

        allKeys.forEach(key => {
          let val1 = String(p1[key] ?? "").trim();
          let val2 = String(p2[key] ?? "").trim();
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
          const isAgreed = val1.toLowerCase() === val2.toLowerCase();
          patientReconciled[key] = {
            m1: val1,
            m2: val2,
            final: isAgreed ? val1 : (val1 || val2),
            status: isAgreed ? "AGREED" : "DISAGREED"
          };
        });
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
      setStatus(`🎉 Hoàn tất ${allReconciledData.length} hồ sơ. AI: ${(aiRunTotalMs / 1000).toFixed(1)} giây; từ lúc tải PDF đến kết quả: ${(fullPipelineMs / 1000).toFixed(1)} giây. ${needsReview ? `Có ${needsReview} hồ sơ cần kiểm tra do thiếu kết quả từ một model.` : "M1 và M2 đã được đối chiếu theo đúng ranh giới OCR."}${skippedIncompleteNotice}`);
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
  function handleFieldChange(key: string, newValue: string) {
    setReconciledData(previous =>
      previous.map((patient, index) => {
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
            final: newValue,
            status: "AGREED" as const
          }
        };
      })
    );
  }

  const totalConflicts = useMemo(() => {
    let count = 0;
    reconciledData.forEach(p => {
      Object.keys(p || {}).forEach(k => {
        if (k !== "_id" && k !== "patientImages" && k !== "_groupingWarning" &&
            (docType !== "ADULT_18" || ADULT_CLINICAL_FIELD_SET.has(k)) &&
            p[k]?.status === "DISAGREED") {
          count++;
        }
      });
    });
    return count;
  }, [reconciledData, docType]);

  async function exportToExcel() {
    if (reconciledData.length === 0 || totalConflicts > 0) return;

    try {
      if (docType === "ADULT_18") {
        // Dùng chính workbook mẫu để giữ nguyên tiêu đề, hàng hướng dẫn, độ rộng,
        // màu sắc, viền, căn lề và định dạng ô. Loại đúng E:X (Họ tên -> Loại hình KCB).
        const templateResponse = await fetch("/templates/form-chuan.xlsx");
        if (!templateResponse.ok) {
          throw new Error("Không tải được mẫu Excel. Hãy đặt form-chuan.xlsx tại public/templates/form-chuan.xlsx.");
        }

        const ExcelJSModule: any = await import("exceljs");
        const ExcelJS = ExcelJSModule.default || ExcelJSModule;
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(await templateResponse.arrayBuffer());

        const sourceWorksheet = workbook.getWorksheet("Trang_tính1") || workbook.worksheets[0];
        if (!sourceWorksheet) throw new Error("File mẫu không có sheet dữ liệu.");

        const outputWorkbook = new ExcelJS.Workbook();
        const worksheet = outputWorkbook.addWorksheet(sourceWorksheet.name || "Trang_tính1");
        const templateDataStartRow = 4; // Hàng 1: tiêu đề, 2: mã trường, 3: hướng dẫn.
        const requiredLastRow = templateDataStartRow + reconciledData.length - 1;

        // Copy đúng A:D và Y:CY sang workbook mới. Cách này loại bỏ hẳn E:X
        // mà không phải splice cột, tránh làm xê dịch merge/range trong file mẫu.
        const sourceColumns = [
  1, 2, 3, 4, 5,
  ...Array.from({ length: 79 }, (_, index) => 25 + index)
];

        const columnCount = sourceColumns.length;

        worksheet.properties = { ...sourceWorksheet.properties };
        worksheet.views = sourceWorksheet.views ? JSON.parse(JSON.stringify(sourceWorksheet.views)) : [];
        worksheet.pageSetup = { ...sourceWorksheet.pageSetup };
        worksheet.pageMargins = sourceWorksheet.pageMargins ? { ...sourceWorksheet.pageMargins } : undefined;
        worksheet.headerFooter = sourceWorksheet.headerFooter ? { ...sourceWorksheet.headerFooter } : undefined;
        worksheet.state = sourceWorksheet.state;

        // Giữ các thiết lập cột từ mẫu, sau đó tinh chỉnh độ rộng theo loại dữ liệu.
        // Các trường lâm sàng dài được mở rộng; trường Có/Không và phân loại gọn hơn.
        const compactFieldPattern = /(PL$|_MA_BENH$|_NOI_THUONG$|_NOI_THAM$|^MACH$|^HUYET_AP$|^CHI_SO_BMI$)/;
        const mediumFieldPattern = /(CHIEU_CAO|CAN_NANG|HAM_TREN|HAM_DUOI|GIOI_TINH|NGAY_SINH)/;
        const wideFieldPattern = /(KET_LUAN|BENH_TAT|BENH_KHAC|TIEU_HOA|HO_HAP|CO_XUONG_KHOP|THAN_KINH|TAM_THAN|DA_LIEU|SAN_PHU_KHOA)/;

        sourceColumns.forEach((sourceCol, index) => {
          const sourceColumn = sourceWorksheet.getColumn(sourceCol);
          const outputColumn = worksheet.getColumn(index + 1);
          if (sourceColumn.hidden) outputColumn.hidden = sourceColumn.hidden;
          if (sourceColumn.outlineLevel) outputColumn.outlineLevel = sourceColumn.outlineLevel;
          if (sourceColumn.style) outputColumn.style = { ...sourceColumn.style };

          const fieldKey = String(sourceWorksheet.getRow(2).getCell(sourceCol).value ?? "").trim();
          let width = sourceColumn.width || 12;
          if (index === 0) width = 6; // STT
          else if (sourceCol === 5) width = 24; // Họ tên
          else if (compactFieldPattern.test(fieldKey)) width = 10;
          else if (mediumFieldPattern.test(fieldKey)) width = 14;
          else if (wideFieldPattern.test(fieldKey)) width = 25;
          else if (fieldKey) width = Math.max(13, Math.min(width, 20));
          outputColumn.width = width;
        });

        // Sao chép nguyên giá trị + style 3 hàng đầu; các hàng dữ liệu lấy style
        // của đúng hàng tương ứng trong mẫu (nếu vượt số dòng mẫu thì dùng hàng 4).
        for (let rowNumber = 1; rowNumber <= requiredLastRow; rowNumber++) {
          const sourceRowNumber = rowNumber <= sourceWorksheet.rowCount ? rowNumber : templateDataStartRow;
          const sourceRow = sourceWorksheet.getRow(sourceRowNumber);
          const outputRow = worksheet.getRow(rowNumber);
          if (sourceRow.height) outputRow.height = sourceRow.height;
          outputRow.hidden = sourceRow.hidden;
          outputRow.outlineLevel = sourceRow.outlineLevel;

          sourceColumns.forEach((sourceCol, index) => {
            const sourceCell = sourceRow.getCell(sourceCol);
            const outputCell = outputRow.getCell(index + 1);
            outputCell.style = JSON.parse(JSON.stringify(sourceCell.style || {}));
            // Dữ liệu cần tự xuống dòng và căn giữa theo chiều dọc để không bị cắt.
            if (rowNumber >= templateDataStartRow) {
              outputCell.alignment = {
                ...(outputCell.alignment || {}),
                vertical: "middle",
                wrapText: true,
                horizontal: index === 0 ? "center" : (sourceCell.alignment?.horizontal || "center")
              };
            }
            outputCell.value = rowNumber <= 3 ? sourceCell.value : null;
          });
        }

        // Mẫu có một ô tiêu đề được gộp theo chiều dọc ở CV1:CV2.
        // Sau khi bỏ E:X, cột CV chuyển thành CB; giữ nguyên merge tương ứng.
        worksheet.mergeCells("CC1:CC2");
if (worksheet.pageSetup) {
  worksheet.pageSetup.printArea = `A1:CF${requiredLastRow}`;
}

        const fieldKeyRow = worksheet.getRow(2);
        reconciledData.forEach((patient, patientIndex) => {
          const outputRow = worksheet.getRow(templateDataStartRow + patientIndex);
          for (let col = 1; col <= columnCount; col++) {
            const key = String(fieldKeyRow.getCell(col).value ?? "").trim();
            if (col === 1) {
              // Cột TT không có mã trường ở hàng 2; tự đánh số thứ tự.
              outputRow.getCell(col).value = patientIndex + 1;
              continue;
            }

            // Cột Dịch vụ cận lâm sàng trong mẫu không có mã trường ở hàng 2;
            // trường này được nhập tại danh mục riêng nên để trống ở sheet này.
            if (!key) {
              outputRow.getCell(col).value = "";
              continue;
            }

            const field = patient[key];
            const finalValue = field && typeof field === "object" && "final" in field
              ? field.final
              : (typeof field === "string" || typeof field === "number" ? field : "");
            const outputCell = outputRow.getCell(col);
            outputCell.value = finalValue ?? "";
            outputCell.alignment = {
              ...(outputCell.alignment || {}),
              vertical: "middle",
              wrapText: true,
              horizontal: col === 1 ? "center" : (outputCell.alignment?.horizontal || "center")
            };
          }

          // Tính chiều cao dựa trên số dòng có thể hiển thị trong từng ô.
          let estimatedLines = 1;
          for (let col = 1; col <= columnCount; col++) {
            const cell = outputRow.getCell(col);
            const value = cell.value;
            const textValue = value == null ? "" : (typeof value === "object" && "text" in value ? String((value as any).text) : String(value));
            if (!textValue) continue;
            const width = worksheet.getColumn(col).width || 12;
            const charsPerLine = Math.max(5, Math.floor(width * 1.15));
            const explicitLines = textValue.split(/\r?\n/).reduce((sum, part) => sum + Math.max(1, Math.ceil(part.length / charsPerLine)), 0);
            estimatedLines = Math.max(estimatedLines, explicitLines);
          }
          outputRow.height = Math.min(90, Math.max(30, estimatedLines * 15 + 6));
        });

        // In ngang, co vừa chiều rộng trang và cho phép nhiều trang theo chiều dọc.
        worksheet.pageSetup = {
          ...(worksheet.pageSetup || {}),
          orientation: "landscape",
          fitToPage: true,
          fitToWidth: 1,
          fitToHeight: 0,
          paperSize: worksheet.pageSetup?.paperSize || 8
        };
        worksheet.pageSetup.printArea = `A1:${worksheet.getColumn(columnCount).letter}${requiredLastRow}`;
        worksheet.pageSetup.printTitlesRow = "1:3";

        const output = await outputWorkbook.xlsx.writeBuffer();
        const blob = new Blob([new Uint8Array(output as any)], {
          type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        // Tên cơ sở được AI trích xuất từ trường in sẵn NOI_LAM_VIEC_HOC_TAP.
        // Dùng final trước, sau đó mới fallback sang kết quả M1/M2.
        const getFieldText = (key: string) => {
          const value = reconciledData
            .map(patient => patient?.[key])
            .map(field => field && typeof field === "object" ? (field.final || field.m1 || field.m2) : field)
            .find(value => typeof value === "string" && value.trim());
          return String(value || "").trim();
        };
        const normalizeFilePart = (value: string) => value
          .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
          .replace(/đ/gi, "d")
          .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
          .replace(/[^a-zA-Z0-9._ -]/g, " ")
          .replace(/[\s._-]+/g, "_")
          .replace(/^_+|_+$/g, "")
          .slice(0, 70);
        const workplace = normalizeFilePart(getFieldText("NOI_LAM_VIEC_HOC_TAP"));
        const dateParts = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit"
        }).formatToParts(new Date());
        const datePart = (type: string) => dateParts.find(part => part.type === type)?.value || "00";
        const exportDate = `${datePart("year")}-${datePart("month")}-${datePart("day")}`;
        const fileBaseName = workplace || "Ho_so_kham_suc_khoe";
        link.download = `${fileBaseName}_${exportDate}.xlsx`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
        setStatus(`✅ Đã xuất ${reconciledData.length} hồ sơ. Excel đã căn chỉnh độ rộng cột, tự xuống dòng và đặt tên theo nơi học tập/làm việc (nếu nhận diện được).`);
        return;
      }

      // Giữ nguyên cách xuất cũ cho loại hồ sơ học sinh, không áp mẫu người lớn.
      const exportArr = reconciledData.map(p => {
        const row: any = {};
        Object.keys(p || {}).forEach(k => {
          if (k !== "_id" && k !== "patientImages" && k !== "_groupingWarning") {
            row[k] = p[k]?.final || "";
          }
        });
        return row;
      });
      const ws = XLSX.utils.json_to_sheet(exportArr);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "KhamSucKhoe");
      XLSX.writeFile(wb, "Data_KhamSucKhoe.xlsx");
    } catch (error: any) {
      console.error("Lỗi xuất Excel:", error);
      setStatus(`❌ Không thể xuất Excel: ${error?.message || "Lỗi không xác định"}`);
    }
  }

  const isWorkspaceReady = reconciledData.length > 0;
  const currentPatientData = isWorkspaceReady ? reconciledData[patientIndex] : null;
  const currentImageUrl = allPdfPages[globalImageIndex]?.displayBase64 || "";
  const patientName = currentPatientData?.HO_TEN?.final || currentPatientData?.HO_TEN?.m1 || `Bệnh nhân #${patientIndex + 1}`;

  return (
    <div style={{ padding: "20px", fontFamily: "sans-serif", maxWidth: "1600px", margin: "0 auto" }}>
      
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "20px" }}>
        <h2>Hệ Thống Bóc Tách Hồ Sơ Hàng Loạt</h2>
        <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
          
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
              {loading ? "⏳ AI Đang Xử Lý..." : `🚀 Chạy AI Toàn Bộ File (${allPdfPages.length} trang)`}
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

      {loading && (
        <div style={{ marginTop: "-10px", marginBottom: "20px", padding: "10px 12px", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", color: "#1e40af", fontSize: "14px" }}>
          <strong>⏳ Tác vụ đang chạy.</strong> Bạn có thể chuyển sang tab Google hoặc tab khác để làm việc. {isTabHidden ? "Tab xử lý hiện đang ở chế độ nền." : "Khi chuyển tab, tiêu đề tab sẽ đổi thành ‘Đang chạy nền’."} Vui lòng không đóng tab này hoặc đóng trình duyệt cho đến khi hoàn tất.
        </div>
      )}

      {isWorkspaceReady && currentPatientData && (
        <div style={{ display: "flex", gap: "20px", height: "80vh" }}>
          
          {/* CỘT 1: DANH SÁCH */}
          <div style={{ width: "250px", background: "#fff", border: "1px solid #e5e7eb", borderRadius: "8px", overflowY: "auto" }}>
            <h3 style={{ padding: "15px", margin: 0, borderBottom: "1px solid #e5e7eb", background: "#f9fafb" }}>
              Danh sách ({reconciledData.length})
            </h3>
            {reconciledData.map((p, idx) => {
              const name = p.HO_TEN?.final || p.HO_TEN?.m1 || `Bệnh nhân #${idx + 1}`;
              // Trạng thái biểu tượng phải dùng đúng cùng tiêu chí với totalConflicts/nút Xuất Excel:
              // chỉ tính các trường thực sự hiển thị và cần người dùng xử lý.
              // Trước đây đoạn này tính cả trường hành chính/metadata bị ẩn, khiến người dùng
              // đã xử lý hết phần khám nhưng biểu tượng vẫn báo đỏ.
              const unresolvedClinicalFields = Object.keys(p || {}).filter(k =>
                k !== "_id" &&
                k !== "patientImages" &&
                k !== "_groupingWarning" &&
                (docType !== "ADULT_18" || ADULT_CLINICAL_FIELD_SET.has(k)) &&
                p[k]?.status === "DISAGREED"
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
          <div style={{ flex: 1, background: "#f9fafb", borderRadius: "8px", border: "1px solid #e5e7eb", display: "flex", flexDirection: "column", overflow: "hidden" }}>
            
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
          <div style={{ width: "450px", background: "#fff", border: "1px solid #e5e7eb", borderRadius: "8px", display: "flex", flexDirection: "column" }}>
             <h3 style={{ padding: "15px", margin: 0, borderBottom: "1px solid #e5e7eb", background: "#f9fafb", color: "#1f2937" }}>
               Chi tiết: {patientName}
             </h3>
             <div 
               ref={formScrollRef} 
               style={{ flex: 1, overflowY: "auto", padding: "15px", display: "flex", flexDirection: "column", gap: "15px" }}
             >
               {Object.keys(currentPatientData || {}).map(key => {
                 if (key === "_id" || key === "patientImages" || key === "_groupingWarning") return null;
                 if (docType === "ADULT_18" && (ADMINISTRATIVE_FIELDS.has(key) || !ADULT_CLINICAL_FIELD_SET.has(key))) return null;
                 const field = currentPatientData[key];
                 const isAgreed = field?.status === "AGREED";

                 return (
                   <div key={key} style={{ 
                     background: isAgreed ? "transparent" : "#fef2f2", 
                     padding: isAgreed ? "0" : "12px", 
                     borderRadius: "8px",
                     border: isAgreed ? "none" : "1px solid #fca5a5"
                   }}>
                     <label style={{ display: "flex", justifyContent: "space-between", fontSize: "12px", fontWeight: "bold", color: "#4b5563", marginBottom: "8px" }}>
                       {key}
                       {!isAgreed && <span style={{ color: "#ef4444", fontSize: "11px", fontWeight: "bold" }}>Bất đồng</span>}
                     </label>
                     
                     {!isAgreed && (
                       <div style={{ display: "flex", gap: "8px", marginBottom: "10px" }}>
                         <button 
                            onClick={() => handleFieldChange(key, field.m1)}
                            style={{ flex: 1, padding: "8px", fontSize: "12px", background: "#dbeafe", color: "#1e3a8a", border: "1px solid #bfdbfe", borderRadius: "6px", cursor: "pointer", textAlign: "left" }}
                         >
                           <strong>M1:</strong> {field?.m1 || "(Trống)"}
                         </button>
                         <button 
                            onClick={() => handleFieldChange(key, field.m2)}
                            style={{ flex: 1, padding: "8px", fontSize: "12px", background: "#e0e7ff", color: "#3730a3", border: "1px solid #c7d2fe", borderRadius: "6px", cursor: "pointer", textAlign: "left" }}
                         >
                           <strong>M2:</strong> {field?.m2 || "(Trống)"}
                         </button>
                       </div>
                     )}

                     <textarea
                        value={field?.final || ""}
                        onChange={(e) => handleFieldChange(key, e.target.value)}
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
        const deleteName = patientToDelete?.HO_TEN?.final || patientToDelete?.HO_TEN?.m1 || "Bệnh nhân chưa rõ tên";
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