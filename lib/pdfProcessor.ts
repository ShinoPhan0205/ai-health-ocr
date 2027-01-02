
import * as pdfjsLib from "pdfjs-dist";
import { PDFDocument } from "pdf-lib";

// Dùng worker cùng phiên bản với pdfjs-dist đang cài trong dự án.
pdfjsLib.GlobalWorkerOptions.workerSrc = `https://unpkg.com/pdfjs-dist@${pdfjsLib.version}/build/pdf.worker.min.mjs`;

export type DocumentMarker = "PATIENT_START" | "LAB_START" | null;

export interface PdfProcessingMetrics {
  pdfLoadMs: number;
  workerInitMs: number;
  renderMs: number;
  blankCheckMs: number;
  headerOcrMs: number;
  footerOcrMs: number;
  imageEncodeMs: number;
  pageProcessingMs: number;
  totalMs: number;
  totalPages: number;
  validPages: number;
  headerOcrCalls: number;
  footerOcrCalls: number;
  footerCandidatePages: number;
}

export interface ValidPage {
  /** Số trang gốc trong PDF, bắt đầu từ 1. */
  pageNumber: number;
  /** Ảnh JPEG chất lượng tối ưu để gửi Gemini. */
  base64: string;
  /** Ảnh JPEG rõ hơn để hiển thị trên giao diện. */
  displayBase64: string;
  /** Dấu mốc nhận diện từ OCR vùng đầu trang. */
  documentMarker?: DocumentMarker;
  /** Văn bản OCR vùng đầu trang. */
  headerText?: string;
  /** Trang có dấu hiệu kết luận cuối cùng của phiếu khám sức khỏe. */
  patientEnd?: boolean;
  /** Trang thuộc phần phiếu xét nghiệm, không gửi Gemini. */
  isLabPage?: boolean;
  /** Có nét mực giống chữ ký ở vùng cuối trang. */
  hasSignature?: boolean;
  /** Có mực đỏ giống dấu mộc ở vùng cuối trang. */
  hasRedStamp?: boolean;
}

export type DetectedDocumentType = "ADULT_18" | "STUDENT" | "UNKNOWN";

interface DocumentTypeEvidence {
  docType: DetectedDocumentType;
  adultScore: number;
  studentScore: number;
  titleScore: number;
  adultStrongSignal: boolean;
  studentStrongSignal: boolean;
}

function scoreDocumentTypeFromText(text: string): DocumentTypeEvidence {
  const normalized = normalizeOcrText(text);
  const words = new Set(normalized.split(/\s+/).filter(Boolean));
  const has = (...values: string[]) => values.some(value => words.has(value));
  const titleScore = ["GIAY", "KHAM", "SUC", "KHOE"].filter(word => words.has(word)).length;

  // OCR thường nhầm 18 thành I8, B8, 1B hoặc O8 trên ảnh scan nghiêng/mờ.
  const hasEighteen = has("18", "I8", "B8", "1B", "O8");
  const hasUnder = has("DUOI", "DU0I", "DUO1");
  const hasSix = has("06", "6", "O6", "06T");
  const hasAge = has("TUOI", "TU0I");
  const hasFrom = has("TU", "TƯ");
  const hasEnough = has("DU", "DU", "DU");
  const hasAbove = has("TRO", "TR0", "LEN", "LÊN");

  const hasAdultAgeHeading = has("NGUOI") && hasEighteen && hasAbove && (has("TUOI") || hasFrom);
  const hasStudentAgeHeading = hasUnder && hasEighteen && (hasSix || has("DEN") || hasAge);

  let studentScore = 0;
  let adultScore = 0;

  // Các dấu hiệu đặc trưng của tiêu đề học sinh.
  if (hasUnder && hasEighteen) studentScore += 4;
  if (hasStudentAgeHeading) studentScore += 4;
  if (has("HOC") && has("SINH")) studentScore += 4;
  if (has("TRUONG") || has("LOP")) studentScore += 2;

  // Các dấu hiệu đặc trưng của tiêu đề người lớn.
  if (hasEighteen && hasAbove) adultScore += 6;
  if (hasEighteen && hasFrom && hasEnough && !hasUnder) adultScore += 4;
  if (has("NGUOI") && hasEighteen && hasAbove) adultScore += 2;
  if (hasEighteen && !hasUnder && (hasFrom || hasAbove)) adultScore += 1;

  // Cụm tiêu đề đầy đủ mạnh hơn một token OCR đơn lẻ.
  // Bảo vệ trường hợp “ĐỦ 18 TUỔI TRỞ LÊN” bị OCR nhầm thành “DƯỚI”.
  if (hasAdultAgeHeading) adultScore += 20;
  if (hasStudentAgeHeading && has("NGUOI")) studentScore += 8;

  // Dấu hiệu đối nghịch giúp giảm nhầm lẫn khi OCR đọc sót một phần tiêu đề.
  if (hasUnder && !hasAdultAgeHeading) adultScore = Math.max(0, adultScore - 4);
  if (hasAbove && !hasUnder && !hasStudentAgeHeading) studentScore = Math.max(0, studentScore - 2);

  const margin = Math.abs(adultScore - studentScore);
  const hasStrongRangeSignal = margin >= 2 && Math.max(adultScore, studentScore) >= 4;
  const docType = hasAdultAgeHeading
    ? "ADULT_18"
    : hasStudentAgeHeading && hasStrongRangeSignal
      ? "STUDENT"
      : hasStrongRangeSignal && (titleScore >= 1 || Math.max(adultScore, studentScore) >= 8)
        ? (adultScore > studentScore ? "ADULT_18" : "STUDENT")
        : "UNKNOWN";

  return { docType, adultScore, studentScore, titleScore, adultStrongSignal: hasAdultAgeHeading, studentStrongSignal: hasStudentAgeHeading };
}

/**
 * Tự nhận diện loại PDF từ tiêu đề biểu mẫu ở đầu tài liệu.
 * OCR tối đa 5 trang đầu và cộng điểm từ nhiều dấu hiệu để chịu được lỗi OCR
 * nhẹ trên tiêu đề. Chỉ trả UNKNOWN khi hai loại hồ sơ thực sự chưa đủ cách biệt.
 */
export async function detectPdfDocumentType(
  file: File,
  onProgress?: (processedPages: number, totalPages: number) => void
): Promise<{ docType: DetectedDocumentType; evidencePage: number | null }> {
  const loadingTask = pdfjsLib.getDocument({ data: await file.arrayBuffer() });
  const pdf = await loadingTask.promise;
  let worker: any = null;
  const canvas = document.createElement("canvas");

  try {
    const { createWorker } = await import("tesseract.js");
    worker = await createWorker("vie");
    await worker.setParameters({ tessedit_pageseg_mode: "6" });
    const context = canvas.getContext("2d", { willReadFrequently: false });
    if (!context) throw new Error("Không thể khởi tạo canvas nhận diện loại PDF.");

    const pagesToCheck = Math.min(5, pdf.numPages);
    let adultScore = 0;
    let studentScore = 0;
    let titleScore = 0;
    let bestEvidencePage: number | null = null;
    let bestEvidenceMargin = 0;
    let adultStrongEvidencePage: number | null = null;
    let studentStrongEvidencePage: number | null = null;
    for (let pageNumber = 1; pageNumber <= pagesToCheck; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      try {
        const viewport = page.getViewport({ scale: 1.35 });
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height * 0.42);
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({
          canvasContext: context,
          viewport,
          transform: [1, 0, 0, 1, 0, 0]
        } as any).promise;
        // OCR vùng tiêu đề phía trên; không OCR nội dung khám hay thông tin cá nhân.
        const result = await worker.recognize(canvas);
        const text = result?.data?.text || "";
        const evidence = scoreDocumentTypeFromText(text);
        adultScore += evidence.adultScore;
        studentScore += evidence.studentScore;
        titleScore = Math.max(titleScore, evidence.titleScore);
        if (evidence.adultStrongSignal && adultStrongEvidencePage === null) adultStrongEvidencePage = pageNumber;
        if (evidence.studentStrongSignal && studentStrongEvidencePage === null) studentStrongEvidencePage = pageNumber;
        const evidenceMargin = Math.abs(evidence.adultScore - evidence.studentScore);
        if (evidenceMargin > bestEvidenceMargin) {
          bestEvidenceMargin = evidenceMargin;
          bestEvidencePage = pageNumber;
        }
        console.info("[KSK Document Type Detection]", {
          page: pageNumber,
          pageDetected: evidence.docType,
          adultScore: evidence.adultScore,
          studentScore: evidence.studentScore,
          titleWordCount: evidence.titleScore
        });
        if (onProgress) onProgress(pageNumber, pagesToCheck);
      } finally {
        page.cleanup();
      }
    }
    const totalMargin = Math.abs(adultScore - studentScore);
    const hasStrongDocumentSignal = totalMargin >= 3 && Math.max(adultScore, studentScore) >= 5;
    const docType = adultStrongEvidencePage !== null && studentStrongEvidencePage === null
      ? "ADULT_18"
      : studentStrongEvidencePage !== null && adultStrongEvidencePage === null
        ? "STUDENT"
        : hasStrongDocumentSignal && (titleScore >= 1 || Math.max(adultScore, studentScore) >= 8)
          ? (adultScore > studentScore ? "ADULT_18" : "STUDENT")
          : "UNKNOWN";
    console.info("[KSK Document Type Detection Summary]", {
      docType,
      adultScore,
      studentScore,
      titleScore,
      adultStrongEvidencePage,
      studentStrongEvidencePage,
      evidencePage: bestEvidencePage
    });
    return { docType, evidencePage: docType === "UNKNOWN" ? null : bestEvidencePage };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    if (worker) await worker.terminate().catch(() => undefined);
    await loadingTask.destroy();
  }
}

function hasVisibleContent(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  sampleCanvas: HTMLCanvasElement,
  sampleContext: CanvasRenderingContext2D
): boolean {
  const sampleWidth = Math.min(180, width);
  const sampleHeight = Math.max(1, Math.round((height / width) * sampleWidth));

  sampleCanvas.width = sampleWidth;
  sampleCanvas.height = sampleHeight;

  sampleContext.drawImage(context.canvas, 0, 0, sampleWidth, sampleHeight);

  const pixels = sampleContext.getImageData(0, 0, sampleWidth, sampleHeight).data;
  let darkPixels = 0;
  const totalPixels = sampleWidth * sampleHeight;

  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i] < 245 || pixels[i + 1] < 245 || pixels[i + 2] < 245) {
      darkPixels++;
    }
  }

  return darkPixels / totalPixels >= 0.0005;
}

function normalizeOcrText(value: string): string {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/Đ/g, "D")
    .replace(/đ/g, "d")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}


function classifyHeader(text: string): DocumentMarker {
  const normalized = normalizeOcrText(text);
  const words = normalized.split(/\s+/).filter(Boolean);
  const wordSet = new Set(words);

  const hasAllWords = (tokens: string[]) =>
    tokens.every(token => wordSet.has(token));

  const countWords = (tokens: string[]) =>
    tokens.filter(token => wordSet.has(token)).length;

  // 1. Nhận diện phiếu kết quả xét nghiệm.
  const hasLabTitle =
    hasAllWords(["KET", "QUA", "XET", "NGHIEM"]) ||
    hasAllWords(["PHIEU", "XET", "NGHIEM"]);

  if (hasLabTitle) return "LAB_START";

  // 2. Loại trừ các tiêu đề cận lâm sàng độc lập.
  const hasDiagnosticTitle =
    (hasAllWords(["KET", "QUA"]) && hasAllWords(["SIEU", "AM"])) ||
    (hasAllWords(["KET", "QUA"]) && hasAllWords(["X", "QUANG"])) ||
    (hasAllWords(["KET", "QUA"]) && hasAllWords(["DIEN", "TIM"])) ||
    (hasAllWords(["CHAN", "DOAN", "HINH", "ANH"]) &&
      wordSet.has("PHIEU"));

  if (hasDiagnosticTitle) return null;

  // 3. Kiểm tra tiêu đề giấy khám sức khỏe.
  const titleTokens = ["GIAY", "KHAM", "SUC", "KHOE"];
  const titleScore = countWords(titleTokens);

  const hasHealthTitle =
    titleScore >= 3 &&
    wordSet.has("KHAM") &&
    wordSet.has("KHOE");

  // 4. Kiểm tra mã số biểu mẫu GKSK.
  // Mã này xuất hiện trong phần đầu của giấy khám,
  // ví dụ: 41959/GKSK-52208/26.
  const hasOfficialDocumentCode =
    wordSet.has("GKSK") ||
    wordSet.has("OKSK");

  // 5. Chỉ xác nhận hồ sơ mới khi đồng thời có tiêu đề
  // và mã biểu mẫu. Không dùng riêng "ĐỊNH KỲ" làm dấu mở hồ sơ.
  if (hasHealthTitle && hasOfficialDocumentCode) {
    return "PATIENT_START";
  }

  return null;
}

/**
 * Chỉ nhận diện trang kết luận khi có đủ dấu hiệu nội dung:
 * - Phân loại sức khỏe chung; và
 * - Kết luận hoặc thông tin bác sĩ/người khám.
 *
 * Không sử dụng chữ ký hoặc dấu mộc đỏ làm điều kiện kết thúc.
 */
function classifyPatientEnd(conclusionRegionText: string, headerText: string): boolean {
  const normalized = normalizeOcrText(`${conclusionRegionText} ${headerText}`);

  const hasOverallClassification = [
    "PHAN LOAI SUC KHOE",
    "XEP LOAI SUC KHOE",
    "PHAN LOAI SK",
    "PHAN LOAI CHUNG"
  ].some(phrase => normalized.includes(phrase));

  // Tiêu đề có thể được in ở phần trên của trang, không nhất thiết nằm ở chân trang.
  const hasConclusionHeading = [
    "KET LUAN",
    "KET LUAN CHUNG",
    "KET LUAN SUC KHOE",
    "KET QUA KHAM SUC KHOE"
  ].some(phrase => normalized.includes(phrase));

  const hasDoctorSign = [
    "BAC SI KHAM",
    "NGUOI KHAM",
    "CHU KY BAC SI",
    "BAC SI"
  ].some(phrase => normalized.includes(phrase));

  // Không lấy riêng chữ "Kết luận" làm điểm kết thúc vì một số biểu mẫu
  // phụ cũng có tiêu đề này. Cần thêm phân loại sức khỏe hoặc thông tin bác sĩ.
  return hasConclusionHeading && (hasOverallClassification || hasDoctorSign);
}

/**
 * Nhận diện trang xét nghiệm tiếp theo sau LAB_START bằng nội dung OCR.
 * Chỉ dùng các dấu hiệu tương đối đặc trưng; không dựa vào các từ chung
 * như "kết quả" hoặc "chỉ số" đơn lẻ để tránh loại nhầm trang khám.
 */
function classifyLabContent(footerText: string, headerText: string): boolean {
  const normalized = normalizeOcrText(`${headerText} ${footerText}`);

  if (normalized.includes("PHIEU KET QUA XET NGHIEM")) return true;

  const diagnosticGroups = [
    ["HUYET HOC", "CONG THUC MAU", "TE BAO MAU"],
    ["SINH HOA", "HOA SINH", "GLUCOSE", "URE", "CREATININ"],
    ["NUOC TIEU", "TONG PHAN TICH NUOC TIEU"],
    ["VI SINH", "VI KHUAN", "NUOI CAY"],
    ["MIEN DICH", "HORMON", "SEROLOGY"],
    ["TEN XET NGHIEM", "CHI SO XET NGHIEM", "KET QUA XET NGHIEM"]
  ];

  const matchedGroups = diagnosticGroups.filter(group =>
    group.some(term => normalized.includes(term))
  ).length;

  const hasReferenceColumn =
    normalized.includes("KHOANG THAM CHIEU") ||
    normalized.includes("TRI SO THAM CHIEU") ||
    normalized.includes("GIA TRI THAM CHIEU");

  return matchedGroups >= 2 || (matchedGroups >= 1 && hasReferenceColumn);
}

interface PatientPageSegment {
  start: number;
  end: number;
  labStart?: number;
}

/**
 * Chia các trang thành từng vùng hồ sơ dựa trên PATIENT_START.
 * LAB_START chỉ đánh dấu vị trí bắt đầu phần xét nghiệm, không kết thúc hồ sơ.
 */
function getPatientSegments(pages: ValidPage[]): PatientPageSegment[] {
  const starts = pages
    .map((page, index) => page.documentMarker === "PATIENT_START" ? index : -1)
    .filter(index => index >= 0);

  return starts.map((start, index) => {
    const end = (starts[index + 1] ?? pages.length) - 1;

    const labStart = pages.findIndex((page, pageIndex) =>
      pageIndex >= start &&
      pageIndex <= end &&
      page.documentMarker === "LAB_START"
    );

    return {
      start,
      end,
      labStart: labStart >= 0 ? labStart : undefined
    };
  });
}

/**
 * Đọc PDF scan:
 * - OCR đầu trang để tìm PATIENT_START và LAB_START.
 * - Tái sử dụng ảnh đã render để OCR vùng kết luận của hồ sơ cuối khi cần.
 * - Các hồ sơ trước kết thúc tại PATIENT_START kế tiếp, không cần OCR footer.
 * - LAB_START đánh dấu phần phụ lục; toàn bộ trang từ đó đến hồ sơ kế tiếp bị loại.
 *
 * Không giả định số trang cố định cho mỗi bệnh nhân.
 */
export async function extractAndFilterPages(
  file: File,
  onProgress?: (
    processedPages: number,
    totalPages: number,
    metrics?: PdfProcessingMetrics
  ) => void
): Promise<ValidPage[][]> {
  const totalStartedAt = Date.now();

  const metrics: PdfProcessingMetrics = {
    pdfLoadMs: 0,
    workerInitMs: 0,
    renderMs: 0,
    blankCheckMs: 0,
    headerOcrMs: 0,
    footerOcrMs: 0,
    imageEncodeMs: 0,
    pageProcessingMs: 0,
    totalMs: 0,
    totalPages: 0,
    validPages: 0,
    headerOcrCalls: 0,
    footerOcrCalls: 0,
    footerCandidatePages: 0
  };

  const pdfLoadStartedAt = Date.now();
  const arrayBuffer = await file.arrayBuffer();
  const pdfLoadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
  const pdf = await pdfLoadingTask.promise;

  metrics.pdfLoadMs = Date.now() - pdfLoadStartedAt;
  metrics.totalPages = pdf.numPages;

  const validPages: ValidPage[] = [];
  const ocrWorkers: any[] = [];
  let processedPages = 0;

  const logicalCores =
    typeof navigator !== "undefined" ? (navigator.hardwareConcurrency || 2) : 2;

  const desiredWorkerCount =
    pdf.numPages >= 20 && logicalCores >= 4 ? 2 : 1;

  try {
    const workerInitStartedAt = Date.now();
    const { createWorker } = await import("tesseract.js");

    for (let i = 0; i < desiredWorkerCount; i++) {
      let worker: any = null;

      try {
        worker = await createWorker("vie");
        await worker.setParameters({ tessedit_pageseg_mode: "6" });
        ocrWorkers.push(worker);
      } catch (workerError) {
        if (worker) {
          await worker.terminate().catch(() => undefined);
        }

        if (ocrWorkers.length === 0) {
          throw workerError;
        }

        console.warn(
          "Không khởi tạo được OCR worker bổ sung; tiếp tục bằng số worker hiện có.",
          workerError
        );
        break;
      }
    }

    metrics.workerInitMs = Date.now() - workerInitStartedAt;

    const processPage = async (
      pageNumber: number,
      ocrWorker: any
    ): Promise<ValidPage | null> => {
      const pageStartedAt = Date.now();
      const page = await pdf.getPage(pageNumber);

      const displayCanvas = document.createElement("canvas");
      const aiCanvas = document.createElement("canvas");
      const headerCanvas = document.createElement("canvas");
      const sampleCanvas = document.createElement("canvas");

      try {
        const displayContext = displayCanvas.getContext("2d", {
          willReadFrequently: true
        });
        const aiContext = aiCanvas.getContext("2d", {
          willReadFrequently: true
        });
        const headerContext = headerCanvas.getContext("2d", {
          willReadFrequently: true
        });
        const sampleContext = sampleCanvas.getContext("2d", {
          willReadFrequently: true
        });

        if (!displayContext || !aiContext || !headerContext || !sampleContext) {
          throw new Error("Trình duyệt không thể khởi tạo canvas để đọc PDF.");
        }

        // Ảnh hiển thị: giữ scale 1.8 và JPEG 0.82.
        const displayViewport = page.getViewport({ scale: 1.8 });

        displayCanvas.width = Math.ceil(displayViewport.width);
        displayCanvas.height = Math.ceil(displayViewport.height);

        displayContext.fillStyle = "#ffffff";
        displayContext.fillRect(0, 0, displayCanvas.width, displayCanvas.height);

        const renderStartedAt = Date.now();

        await page.render({
          canvasContext: displayContext,
          viewport: displayViewport
        } as any).promise;

        metrics.renderMs += Date.now() - renderStartedAt;

        const blankCheckStartedAt = Date.now();

        const pageHasVisibleContent = hasVisibleContent(
          displayContext,
          displayCanvas.width,
          displayCanvas.height,
          sampleCanvas,
          sampleContext
        );

        metrics.blankCheckMs += Date.now() - blankCheckStartedAt;

        if (!pageHasVisibleContent) return null;

        const displayEncodeStartedAt = Date.now();
        const displayBase64 = displayCanvas.toDataURL("image/jpeg", 0.82);
        metrics.imageEncodeMs += Date.now() - displayEncodeStartedAt;

        // OCR nhanh vùng đầu trang: chỉ lấy 28% phía trên và thu nhỏ về
        // tối đa 820px chiều rộng. Không OCR toàn trang, không phóng lớn ảnh.
        // Ảnh Gemini được suy ra từ ảnh hiển thị ở scale 1.8.
        const headerSourceHeight = Math.max(
          1,
          Math.floor(displayCanvas.height * 0.28)
        );

        const headerScale = Math.min(1, 820 / displayCanvas.width);

        headerCanvas.width = Math.max(
          1,
          Math.round(displayCanvas.width * headerScale)
        );

        headerCanvas.height = Math.max(
          1,
          Math.round(headerSourceHeight * headerScale)
        );

        headerContext.fillStyle = "#ffffff";
        headerContext.fillRect(0, 0, headerCanvas.width, headerCanvas.height);

        headerContext.drawImage(
          displayCanvas,
          0,
          0,
          displayCanvas.width,
          headerSourceHeight,
          0,
          0,
          headerCanvas.width,
          headerCanvas.height
        );

        let headerText = "";

        const headerOcrStartedAt = Date.now();

        try {
          const ocrResult = await ocrWorker.recognize(headerCanvas);
          metrics.headerOcrCalls++;
          headerText = ocrResult?.data?.text || "";
        } catch (ocrError) {
          console.warn(
            `Không OCR được vùng đầu trang ${pageNumber}:`,
            ocrError
          );
        } finally {
          metrics.headerOcrMs += Date.now() - headerOcrStartedAt;
        }

        const documentMarker = classifyHeader(headerText);

        const normalizedHeaderForLog = normalizeOcrText(headerText);
        const headerWordSetForLog = new Set(normalizedHeaderForLog.split(/\s+/).filter(Boolean));
        console.info("[KSK Header Marker]", {
          page: pageNumber,
          marker: documentMarker || "NONE",
          headerOcrChars: headerText.length,
          normalizedTitleWords: ["GIAY", "KHAM", "SUC", "KHOE"].filter(word => headerWordSetForLog.has(word)),
          has18Token: ["18", "I8", "L8", "IB", "1B"].some(word => headerWordSetForLog.has(word)),
          adultContextWords: ["NGUOI", "TU", "DU", "TUOI", "TRO", "LEN"].filter(word => headerWordSetForLog.has(word)),
          hasPeriodicContext: headerWordSetForLog.has("DINH") && headerWordSetForLog.has("KY"),
          headerCrop: "top-28%, max-width-820px",
          hasLabTitleWords: ["KET", "QUA", "XET", "NGHIEM"].every(word => headerWordSetForLog.has(word))
        });

        // Tạo ảnh Gemini từ raster 1.8 đã render thay vì render PDF lần thứ hai.
        // Giảm kích thước bằng canvas 2D nhanh hơn nhiều so với gọi page.render()
        // lần nữa, đồng thời vẫn giữ đủ độ phân giải cho chữ viết tay và dấu tick.
        // Ảnh hiển thị vẫn giữ scale 1.8; chỉ ảnh gửi M1/M2 được thu nhỏ riêng.
        // Mức 1.20/1.8 vẫn đủ cho chữ viết tay và dấu tick, nhưng giảm đáng kể payload.
        const aiScale = 1.20 / 1.8;
        aiCanvas.width = Math.max(1, Math.round(displayCanvas.width * aiScale));
        aiCanvas.height = Math.max(1, Math.round(displayCanvas.height * aiScale));

        aiContext.fillStyle = "#ffffff";
        aiContext.fillRect(0, 0, aiCanvas.width, aiCanvas.height);
        aiContext.imageSmoothingEnabled = true;
        aiContext.imageSmoothingQuality = "high";
        aiContext.drawImage(
          displayCanvas,
          0,
          0,
          displayCanvas.width,
          displayCanvas.height,
          0,
          0,
          aiCanvas.width,
          aiCanvas.height
        );

        const aiEncodeStartedAt = Date.now();
        const base64 = aiCanvas.toDataURL("image/jpeg", 0.75);
        metrics.imageEncodeMs += Date.now() - aiEncodeStartedAt;

        return {
          pageNumber,
          base64,
          displayBase64,
          documentMarker,
          headerText,
          patientEnd: false,
          isLabPage: documentMarker === "LAB_START"
        };
      } finally {
        page.cleanup();

        displayCanvas.width = 0;
        displayCanvas.height = 0;
        aiCanvas.width = 0;
        aiCanvas.height = 0;
        headerCanvas.width = 0;
        headerCanvas.height = 0;
        sampleCanvas.width = 0;
        sampleCanvas.height = 0;

        processedPages++;
        metrics.pageProcessingMs += Date.now() - pageStartedAt;

        if (
          onProgress &&
          (
            processedPages === 1 ||
            processedPages % 2 === 0 ||
            processedPages === pdf.numPages
          )
        ) {
          onProgress(processedPages, pdf.numPages, {
            ...metrics,
            totalMs: Date.now() - totalStartedAt
          });
        }
      }
    };

    // Render/OCR đầu trang theo nhóm nhỏ, giữ nguyên thứ tự trang.
    const concurrency = Math.max(1, ocrWorkers.length);

    for (
      let firstPage = 1;
      firstPage <= pdf.numPages;
      firstPage += concurrency
    ) {
      const pageNumbers = Array.from(
        { length: Math.min(concurrency, pdf.numPages - firstPage + 1) },
        (_, offset) => firstPage + offset
      );

      const settled = await Promise.allSettled(
        pageNumbers.map((pageNumber, index) =>
          processPage(pageNumber, ocrWorkers[index])
        )
      );

      const failed = settled.find(
        (item): item is PromiseRejectedResult => item.status === "rejected"
      );

      if (failed) throw failed.reason;

      for (const item of settled) {
        if (item.status === "fulfilled" && item.value) {
          validPages.push(item.value);
        }
      }
    }

    /*
     * TỐI ƯU FOOTER OCR:
     * - Các hồ sơ trước: điểm kết thúc chính là trang ngay trước PATIENT_START
     *   kế tiếp, vì vậy không cần OCR footer các trang này.
     * - Chỉ hồ sơ cuối cùng không có PATIENT_START kế tiếp nên cần xác nhận patientEnd.
     * - Các hồ sơ trước kết thúc tại PATIENT_START kế tiếp; phần sau LAB_START bị loại.
     * - Quét hồ sơ cuối từ cuối PDF trở ngược; OCR toàn trang theo lô nhỏ.
     *
     * LAB_START là ranh giới giữa phiếu khám cần trích xuất và phần phụ lục.
     * Toàn bộ trang từ LAB_START đến trước PATIENT_START tiếp theo được loại.
     */
    const patientSegments = getPatientSegments(validPages);
    const finalSegment = patientSegments.length > 0
      ? patientSegments[patientSegments.length - 1]
      : undefined;

    // Theo yêu cầu nghiệp vụ: chỉ lấy phiếu khám sức khỏe đầu tiên đến
    // phần kết luận. Khi đã gặp LAB_START, toàn bộ phần còn lại của hồ sơ
    // là phụ lục/xét nghiệm đính kèm, không gửi Gemini (kể cả xét nghiệm
    // nối tiếp không lặp tiêu đề, siêu âm hoặc trang lưu trữ đi kèm).
    // PATIENT_START kế tiếp sẽ mở hồ sơ mới và kết thúc vùng loại bỏ này.
    for (const segment of patientSegments) {
      if (segment.labStart === undefined) continue;
      for (let index = segment.labStart; index <= segment.end; index++) {
        validPages[index].isLabPage = true;
      }
    }

    // Bảo đảm mọi trang có marker LAB_START đều bị loại, kể cả trường hợp
    // marker xuất hiện ở trang đầu của một segment hoặc OCR segment bất thường.
    for (const page of validPages) {
      if (page.documentMarker === "LAB_START") page.isLabPage = true;
    }

    const excludedAttachmentRanges = patientSegments
      .filter(segment => segment.labStart !== undefined)
      .map(segment => ({
        startPage: validPages[segment.labStart!].pageNumber,
        endPage: validPages[segment.end].pageNumber
      }));

    console.info("[KSK Segmentation]", {
      patientStartPages: validPages
        .filter(page => page.documentMarker === "PATIENT_START")
        .map(page => ({
          page: page.pageNumber,
          headerText: (page.headerText || "").replace(/\s+/g, " ").trim().slice(0, 180)
        })),
      patientSegments: patientSegments.map((segment, index) => ({
        segment: index,
        startPage: validPages[segment.start]?.pageNumber,
        endPage: validPages[segment.end]?.pageNumber,
        labStartPage: segment.labStart === undefined
          ? null
          : validPages[segment.labStart]?.pageNumber
      })),
      excludedAttachmentRanges
    });

    // Chỉ tìm điểm kết thúc trong phần phiếu khám, không OCR phụ lục xét nghiệm.
    // Nếu có LAB_START thì trang ngay trước LAB_START là giới hạn tìm kiếm.
    const finalExamEnd = finalSegment
      ? (finalSegment.labStart !== undefined
          ? finalSegment.labStart - 1
          : finalSegment.end)
      : -1;

    // Bắt đầu từ 4 trang cuối của phiếu khám; chỉ mở rộng khi chưa tìm thấy.
    // Giới hạn 10 trang để cân bằng khả năng tìm thấy kết luận và thời gian OCR.
    const MAX_CONCLUSION_CANDIDATES = 10;
    const INITIAL_CONCLUSION_CANDIDATES = 4;
    const CONCLUSION_BATCH_SIZE = Math.min(2, ocrWorkers.length);

    const conclusionCandidatePages: ValidPage[] = finalSegment && finalExamEnd >= finalSegment.start
      ? validPages
          .slice(finalSegment.start, finalExamEnd + 1)
          .reverse()
          .slice(0, MAX_CONCLUSION_CANDIDATES)
      : [];

    metrics.footerCandidatePages = conclusionCandidatePages.length;

    /**
     * OCR TOÀN BỘ trang kết luận từ ảnh displayBase64 đã tạo ở lượt render chính.
     * Không bỏ vùng đầu trang: mục kết luận có thể xuất hiện ở bất kỳ vị trí nào.
     * Không gọi pdf.getPage()/page.render() lần thứ hai.
     */
    const processConclusionFromExistingImage = async (
      validPage: ValidPage,
      ocrWorker: any
    ): Promise<void> => {
      const startedAt = Date.now();
      const conclusionCanvas = document.createElement("canvas");

      try {
        const context = conclusionCanvas.getContext("2d", {
          willReadFrequently: true
        });
        if (!context) {
          throw new Error("Trình duyệt không thể khởi tạo canvas OCR kết luận.");
        }

        const image = new Image();
        image.src = validPage.displayBase64;
        const imageLoad = typeof image.decode === "function"
          ? image.decode()
          : new Promise<void>((resolve, reject) => {
              image.onload = () => resolve();
              image.onerror = () => reject(new Error("Không giải mã được ảnh trang PDF."));
            });
        let imageTimeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            imageLoad,
            new Promise<never>((_, reject) => {
              imageTimeout = setTimeout(
                () => reject(new Error("Giải mã ảnh kết luận quá lâu; bỏ qua trang này để tiếp tục.")),
                30_000
              );
            })
          ]);
        } finally {
          if (imageTimeout) clearTimeout(imageTimeout);
        }

        // Giữ toàn bộ trang 0%-100%, chỉ thu nhỏ theo chiều rộng tối đa 1000px.
        // Đây là bản raster có sẵn nên không phát sinh thêm PDF render.
        const scale = Math.min(1, 1000 / image.naturalWidth);
        conclusionCanvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        conclusionCanvas.height = Math.max(1, Math.round(image.naturalHeight * scale));

        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, conclusionCanvas.width, conclusionCanvas.height);
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = "high";
        context.drawImage(
          image,
          0,
          0,
          image.naturalWidth,
          image.naturalHeight,
          0,
          0,
          conclusionCanvas.width,
          conclusionCanvas.height
        );

        const ocrStartedAt = Date.now();
        try {
          const result = await ocrWorker.recognize(conclusionCanvas);
          metrics.footerOcrCalls++;
          const conclusionText = result?.data?.text || "";
          validPage.patientEnd = classifyPatientEnd(
            conclusionText,
            validPage.headerText || ""
          );

          // Chỉ log cờ nhận diện, không log nội dung y tế OCR.
          const normalized = normalizeOcrText(`${conclusionText} ${validPage.headerText || ""}`);
          console.debug("[KSK Final Patient Detection]", {
            page: validPage.pageNumber,
            patientEnd: validPage.patientEnd,
            hasConclusionHeading: ["KET LUAN", "KET LUAN CHUNG", "KET LUAN SUC KHOE", "KET QUA KHAM SUC KHOE"].some(x => normalized.includes(x)),
            hasOverallClassification: ["PHAN LOAI SUC KHOE", "XEP LOAI SUC KHOE", "PHAN LOAI SK", "PHAN LOAI CHUNG"].some(x => normalized.includes(x)),
            hasDoctorText: ["BAC SI KHAM", "NGUOI KHAM", "CHU KY BAC SI", "BAC SI"].some(x => normalized.includes(x)),
            crop: "full-page-100%, max-width-1000px"
          });
        } finally {
          metrics.footerOcrMs += Date.now() - ocrStartedAt;
        }
      } catch (error) {
        console.warn(
          `Không OCR được vùng kết luận trang PDF ${validPage.pageNumber}:`,
          error
        );
      } finally {
        conclusionCanvas.width = 0;
        conclusionCanvas.height = 0;
        metrics.pageProcessingMs += Date.now() - startedAt;
      }
    };

    let conclusionPagesProcessed = 0;
    let finalPatientEndFound = false;

    if (conclusionCandidatePages.length > 0) {
      console.info("[KSK Final Patient Detection]", {
        candidatePages: conclusionCandidatePages.map(page => page.pageNumber),
        initialCandidates: INITIAL_CONCLUSION_CANDIDATES,
        maxCandidates: MAX_CONCLUSION_CANDIDATES,
        source: "existing displayBase64; no second PDF render"
      });

      const initialCount = Math.min(
        INITIAL_CONCLUSION_CANDIDATES,
        conclusionCandidatePages.length
      );

      // OCR theo lô nhỏ tối đa 2 trang: tận dụng worker thứ hai nếu có,
      // nhưng dừng ngay sau lô đầu tiên phát hiện trang kết luận.
      for (
        let batchStart = 0;
        batchStart < conclusionCandidatePages.length;
        batchStart += CONCLUSION_BATCH_SIZE
      ) {
        const batch = conclusionCandidatePages.slice(
          batchStart,
          batchStart + CONCLUSION_BATCH_SIZE
        );

        await Promise.all(
          batch.map((validPage, workerIndex) =>
            processConclusionFromExistingImage(
              validPage,
              ocrWorkers[workerIndex] || ocrWorkers[0]
            )
          )
        );
        conclusionPagesProcessed += batch.length;

        const foundPage = batch.find(page => page.patientEnd);
        if (foundPage) {
          finalPatientEndFound = true;
          console.info(
            `[KSK Final Patient Detection] Tìm thấy kết luận tại trang PDF ${foundPage.pageNumber}; đã OCR ${conclusionPagesProcessed} trang.`
          );
          break;
        }

        if (
          batchStart + batch.length >= initialCount &&
          batchStart + batch.length < conclusionCandidatePages.length
        ) {
          console.info(
            `[KSK Final Patient Detection] Chưa thấy kết luận trong ${initialCount} trang cuối; tiếp tục mở rộng tìm kiếm.`
          );
        }
      }
    }

    console.info("[KSK Conclusion OCR Summary]", {
      finalExamPagesAvailable: finalSegment && finalExamEnd >= finalSegment.start
        ? finalExamEnd - finalSegment.start + 1
        : 0,
      footerCandidatePages: conclusionCandidatePages.length,
      conclusionPagesActuallyProcessed: conclusionPagesProcessed,
      finalPatientEndFound,
      footerOcrCalls: metrics.footerOcrCalls,
      secondPdfRenderCount: 0
    });

    /*
     * Kết quả phân đoạn:
     * - Hồ sơ trung gian: kết thúc ngay trước PATIENT_START kế tiếp.
     * - Hồ sơ cuối: tìm patientEnd trong tối đa 10 trang cuối của phiếu khám.
     * - Ảnh render chính được tái sử dụng; không render PDF lần thứ hai.
     */

  } finally {
    await Promise.allSettled(
      ocrWorkers.map(worker => worker.terminate())
    );

    await pdfLoadingTask.destroy();
  }

  metrics.validPages = validPages.length;
  metrics.totalMs = Date.now() - totalStartedAt;

  console.groupCollapsed("[KSK Performance] PDF processing");
  console.table(metrics);
  console.groupEnd();

  return validPages.length > 0 ? [validPages] : [];
}


/**
 * Nén PDF dành RIÊNG cho KEY 3 phân loại loại trang.
 * PDF này được raster hóa ở độ phân giải vừa đủ để đọc tiêu đề biểu mẫu.
 * Không dùng bản nén này cho M1/M2: hai model sẽ nhận ảnh render từ PDF gốc.
 */
export interface CompressedPdfResult {
  file: File;
  totalPages: number;
  originalSizeBytes: number;
  compressedSizeBytes: number;
}

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const commaIndex = dataUrl.indexOf(",");
  if (commaIndex < 0) throw new Error("Không thể mã hóa ảnh PDF.");
  const binary = atob(dataUrl.slice(commaIndex + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function compressPdfForClassification(
  file: File,
  onProgress?: (processedPages: number, totalPages: number) => void
): Promise<CompressedPdfResult> {
  const sourceBytes = await file.arrayBuffer();
  const sourcePdfLoadingTask = pdfjsLib.getDocument({ data: sourceBytes });
  const sourcePdf = await sourcePdfLoadingTask.promise;
  const totalPages = sourcePdf.numPages;
  const outputPdf = await PDFDocument.create();
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: false });

  if (!context) {
    await sourcePdfLoadingTask.destroy();
    throw new Error("Trình duyệt không thể khởi tạo canvas để nén PDF.");
  }

  try {
    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber++) {
      const page = await sourcePdf.getPage(pageNumber);
      try {
        // KEY 3 chỉ cần phân loại biểu mẫu, không cần độ phân giải dùng để đọc chữ viết tay.
        const sourceViewport = page.getViewport({ scale: 1 });
        const renderViewport = page.getViewport({ scale: 1.0 });
        canvas.width = Math.ceil(renderViewport.width);
        canvas.height = Math.ceil(renderViewport.height);
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({
          canvasContext: context,
          viewport: renderViewport
        } as any).promise;

        const jpegBytes = dataUrlToBytes(canvas.toDataURL("image/jpeg", 0.60));
        const embeddedImage = await outputPdf.embedJpg(jpegBytes);
        const outputPage = outputPdf.addPage([
          sourceViewport.width,
          sourceViewport.height
        ]);
        outputPage.drawImage(embeddedImage, {
          x: 0,
          y: 0,
          width: sourceViewport.width,
          height: sourceViewport.height
        });
      } finally {
        page.cleanup();
        canvas.width = 0;
        canvas.height = 0;
      }

      if (onProgress && (pageNumber === 1 || pageNumber % 2 === 0 || pageNumber === totalPages)) {
        onProgress(pageNumber, totalPages);
      }
    }

    const compressedBytes = await outputPdf.save({ useObjectStreams: true });
    const outputBlob = new Blob([compressedBytes as BlobPart], { type: "application/pdf" });
    const safeName = file.name.replace(/\.pdf$/i, "").replace(/[^a-zA-Z0-9._-]+/g, "_");
    const compressedFile = new File([outputBlob], `${safeName}.key3-compressed.pdf`, {
      type: "application/pdf",
      lastModified: Date.now()
    });

    return {
      file: compressedFile,
      totalPages,
      originalSizeBytes: file.size,
      compressedSizeBytes: compressedFile.size
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    await sourcePdfLoadingTask.destroy();
  }
}

/**
 * Render CHỈ các trang MAIN_EXAM đã được KEY 3 xác nhận từ PDF GỐC.
 * Không chạy Tesseract, không OCR đầu trang/footer và không dùng PDF nén.
 */
export async function renderSelectedPdfPages(
  file: File,
  requestedPageNumbers: number[],
  onProgress?: (processedPages: number, totalPages: number) => void,
  options: {
    displayScale?: number;
    displayQuality?: number;
    aiScale?: number;
    aiQuality?: number;
  } = {}
): Promise<ValidPage[]> {
  const pageNumbers = Array.from(new Set(requestedPageNumbers))
    .filter(value => Number.isInteger(value) && value >= 1)
    .sort((a, b) => a - b);

  if (pageNumbers.length === 0) {
    throw new Error("KEY 3 không trả về trang MAIN_EXAM hợp lệ.");
  }

  const pdfBytes = await file.arrayBuffer();
  const pdfLoadingTask = pdfjsLib.getDocument({ data: pdfBytes });
  const pdf = await pdfLoadingTask.promise;
  const invalidPage = pageNumbers.find(pageNumber => pageNumber > pdf.numPages);
  if (invalidPage) {
    await pdfLoadingTask.destroy();
    throw new Error(`KEY 3 trả về số trang ${invalidPage} vượt quá ${pdf.numPages} trang PDF gốc.`);
  }

  const output: ValidPage[] = [];
  const displayCanvas = document.createElement("canvas");
  const aiCanvas = document.createElement("canvas");
  const displayContext = displayCanvas.getContext("2d", { willReadFrequently: false });
  const aiContext = aiCanvas.getContext("2d", { willReadFrequently: false });

  if (!displayContext || !aiContext) {
    await pdfLoadingTask.destroy();
    throw new Error("Trình duyệt không thể khởi tạo canvas để render trang khám.");
  }

  try {
    for (let index = 0; index < pageNumbers.length; index++) {
      const pageNumber = pageNumbers[index];
      const page = await pdf.getPage(pageNumber);
      try {
        // Giữ chất lượng ảnh gốc tương đương pipeline trước đây cho M1/M2.
        const displayScale = options.displayScale ?? 1.8;
        const displayQuality = options.displayQuality ?? 0.82;
        const aiScale = options.aiScale ?? 1.2;
        const aiQuality = options.aiQuality ?? 0.75;
        const displayViewport = page.getViewport({ scale: displayScale });
        displayCanvas.width = Math.ceil(displayViewport.width);
        displayCanvas.height = Math.ceil(displayViewport.height);
        displayContext.fillStyle = "#ffffff";
        displayContext.fillRect(0, 0, displayCanvas.width, displayCanvas.height);
        await page.render({
          canvasContext: displayContext,
          viewport: displayViewport
        } as any).promise;

        const displayBase64 = displayCanvas.toDataURL("image/jpeg", displayQuality);

        // Chỉ giảm ảnh AI; displayBase64 vẫn giữ chất lượng để người dùng đối chiếu.
        const aiScaleRatio = aiScale / displayScale;
        aiCanvas.width = Math.max(1, Math.round(displayCanvas.width * aiScaleRatio));
        aiCanvas.height = Math.max(1, Math.round(displayCanvas.height * aiScaleRatio));
        aiContext.fillStyle = "#ffffff";
        aiContext.fillRect(0, 0, aiCanvas.width, aiCanvas.height);
        aiContext.imageSmoothingEnabled = true;
        aiContext.imageSmoothingQuality = "high";
        aiContext.drawImage(
          displayCanvas,
          0,
          0,
          displayCanvas.width,
          displayCanvas.height,
          0,
          0,
          aiCanvas.width,
          aiCanvas.height
        );
        const base64 = aiCanvas.toDataURL("image/jpeg", aiQuality);

        output.push({
          pageNumber,
          base64,
          displayBase64,
          documentMarker: null,
          headerText: "",
          patientEnd: false,
          isLabPage: false
        });
      } finally {
        page.cleanup();
        displayCanvas.width = 0;
        displayCanvas.height = 0;
        aiCanvas.width = 0;
        aiCanvas.height = 0;
      }

      if (onProgress && (index === 0 || (index + 1) % 2 === 0 || index + 1 === pageNumbers.length)) {
        onProgress(index + 1, pageNumbers.length);
      }
    }
  } finally {
    displayCanvas.width = 0;
    displayCanvas.height = 0;
    aiCanvas.width = 0;
    aiCanvas.height = 0;
    await pdfLoadingTask.destroy();
  }

  return output;
}

/** Render toàn bộ trang PDF cho các công cụ trích xuất tài liệu độc lập như CCCD. */
export async function renderAllPdfPages(
  file: File,
  onProgress?: (processedPages: number, totalPages: number) => void,
  options: {
    displayScale?: number;
    displayQuality?: number;
    aiScale?: number;
    aiQuality?: number;
  } = {}
): Promise<ValidPage[]> {
  const pdfBytes = await file.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: pdfBytes });
  const pdf = await loadingTask.promise;
  const pageNumbers = Array.from({ length: pdf.numPages }, (_, index) => index + 1);
  await loadingTask.destroy();
  return renderSelectedPdfPages(file, pageNumbers, onProgress, options);
}
