
import * as pdfjsLib from "pdfjs-dist";

// Dùng worker cùng phiên bản với pdfjs-dist đang cài trong dự án.
pdfjsLib.GlobalWorkerOptions.workerSrc = `https://unpkg.com/pdfjs-dist@${pdfjsLib.version}/build/pdf.worker.min.mjs`;

export type DocumentType = "ADULT_18" | "STUDENT" | "UNKNOWN";
export type DocumentMarker = "PATIENT_START" | "STUDENT_START" | "LAB_START" | null;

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
  /** Loại biểu mẫu nhận diện từ OCR đầu trang; đồng nhất theo PDF. */
  detectedDocumentType?: DocumentType;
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
  const hasAllWords = (tokens: string[]) => tokens.every(token => wordSet.has(token));
  const countWords = (tokens: string[]) => tokens.filter(token => wordSet.has(token)).length;

  // Phiếu xét nghiệm được nhận diện trước để không nhầm với phiếu khám.
  const hasLabTitle =
    hasAllWords(["PHIEU", "KET", "QUA", "XET", "NGHIEM"]) ||
    hasAllWords(["PHIEU", "XET", "NGHIEM"]) ||
    hasAllWords(["KET", "QUA", "XET", "NGHIEM"]);
  if (hasLabTitle) return "LAB_START";

  // Không nhận các tiêu đề cận lâm sàng riêng lẻ là trang bắt đầu hồ sơ.
  const hasDiagnosticTitle =
    (wordSet.has("KET") && wordSet.has("QUA") && wordSet.has("SIEU") && wordSet.has("AM")) ||
    (wordSet.has("KET") && wordSet.has("QUA") && wordSet.has("X") && wordSet.has("QUANG")) ||
    (wordSet.has("KET") && wordSet.has("QUA") && wordSet.has("DIEN") && wordSet.has("TIM")) ||
    (hasAllWords(["CHAN", "DOAN", "HINH", "ANH"]) && wordSet.has("PHIEU"));
  if (hasDiagnosticTitle) return null;

  const hasHealthTitle = countWords(["GIAY", "KHAM", "SUC", "KHOE"]) >= 3 &&
    wordSet.has("KHAM") && wordSet.has("KHOE");
  if (!hasHealthTitle) return null;

  // HỌC SINH: cần có ngữ cảnh tuổi dưới 18 và điểm bắt đầu dải tuổi.
  // Chấp nhận OCR đọc 06 thành 6/O6/O; không dùng riêng từ "định kỳ"
  // vì cả biểu mẫu người lớn và học sinh đều có cụm này.
  const hasUnder18 = wordSet.has("DUOI") && wordSet.has("18") && wordSet.has("TUOI");
  const hasAgeLowerBound =
    wordSet.has("06") || wordSet.has("6") || wordSet.has("O6") ||
    (wordSet.has("TU") && wordSet.has("DU") && (wordSet.has("NGUOI") || wordSet.has("DUNG")));
  const studentTitleContext =
    hasUnder18 && hasAgeLowerBound &&
    (wordSet.has("DEN") || wordSet.has("DUNG") || wordSet.has("NGUOI"));
  if (studentTitleContext) return "STUDENT_START";

  // NGƯỜI LỚN: yêu cầu có dấu hiệu đủ 18 tuổi trở lên. Không dùng riêng
  // "định kỳ" làm điều kiện vì tiêu đề học sinh cũng có cụm "khám sức khỏe định kỳ".
  const hasAdultAgePhrase =
    wordSet.has("18") && wordSet.has("TUOI") &&
    (wordSet.has("TRO") || wordSet.has("LEN") || (wordSet.has("TU") && wordSet.has("DU")));
  if (hasAdultAgePhrase) return "PATIENT_START";

  return null;
}

/**
 * Nhận diện dấu hiệu chữ ký và dấu mộc đỏ bằng màu pixel ở vùng cuối trang.
 * Đây chỉ là thông tin hỗ trợ kiểm tra, KHÔNG dùng làm điều kiện kết thúc hồ sơ.
 */
function detectSignatureAndRedStamp(
  canvas: HTMLCanvasElement
): {
  hasSignature: boolean;
  hasRedStamp: boolean;
  redRatio: number;
  signatureRatio: number;
  redPixels: number;
  signatureInkPixels: number;
} {
  const context = canvas.getContext("2d", { willReadFrequently: true });

  if (!context || canvas.width < 2 || canvas.height < 2) {
    return {
      hasSignature: false,
      hasRedStamp: false,
      redRatio: 0,
      signatureRatio: 0,
      redPixels: 0,
      signatureInkPixels: 0
    };
  }

  const width = canvas.width;
  const height = canvas.height;
  const pixels = context.getImageData(0, 0, width, height).data;

  let redPixels = 0;
  let signatureInkPixels = 0;

  const signatureStartY = Math.floor(height * 0.18);
  const signatureEndY = Math.floor(height * 0.96);
  const signatureMinX = Math.floor(width * 0.04);
  const signatureMaxX = Math.floor(width * 0.97);

  const signatureAreaPixels =
    Math.max(1, signatureEndY - signatureStartY) *
    Math.max(1, signatureMaxX - signatureMinX);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      const alpha = pixels[i + 3];

      if (alpha < 40) continue;

      const isRedInk =
        r > 105 &&
        r > g * 1.18 &&
        r > b * 1.12 &&
        g < 215 &&
        b < 215;

      if (isRedInk) redPixels++;

      if (
        y >= signatureStartY &&
        y <= signatureEndY &&
        x >= signatureMinX &&
        x <= signatureMaxX
      ) {
        const isDarkOrBlueInk =
          (r < 155 && g < 165 && b < 185) ||
          (b > r * 1.12 && b > g * 1.04 && b < 225);

        const isNotRed = !(r > g * 1.18 && r > b * 1.12);

        if (isDarkOrBlueInk && isNotRed) {
          signatureInkPixels++;
        }
      }
    }
  }

  const totalPixels = width * height;
  const redRatio = redPixels / Math.max(1, totalPixels);
  const signatureRatio = signatureInkPixels / signatureAreaPixels;

  return {
    hasRedStamp: redPixels >= 25 && redRatio >= 0.00006,
    hasSignature: signatureInkPixels >= 55 && signatureRatio >= 0.00045,
    redRatio,
    signatureRatio,
    redPixels,
    signatureInkPixels
  };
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
    .map((page, index) => (page.documentMarker === "PATIENT_START" || page.documentMarker === "STUDENT_START") ? index : -1)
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
 * - OCR đầu trang để tìm PATIENT_START, STUDENT_START và LAB_START.
 * - Các hồ sơ được phân đoạn theo marker bắt đầu kế tiếp; không giả định số trang cố định.
 * - Chỉ OCR bổ sung vùng kết luận của hồ sơ cuối để tìm patientEnd.
 * - Loại từng trang xét nghiệm được nhận diện rõ; không loại hàng loạt phần còn lại của hồ sơ.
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
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;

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
        // Ảnh hiển thị (1.8) và ảnh gửi Gemini (1.35) giữ nguyên chất lượng.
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
          detectedType: documentMarker === "STUDENT_START" ? "STUDENT" : documentMarker === "PATIENT_START" ? "ADULT_18" : "UNKNOWN",
          headerOcrChars: headerText.length,
          normalizedTitleWords: ["GIAY", "KHAM", "SUC", "KHOE"].filter(word => headerWordSetForLog.has(word)),
          has18Token: ["18", "I8", "L8", "IB", "1B"].some(word => headerWordSetForLog.has(word)),
          adultContextWords: ["NGUOI", "TU", "DU", "TUOI", "TRO", "LEN"].filter(word => headerWordSetForLog.has(word)),
          hasPeriodicContext: headerWordSetForLog.has("DINH") && headerWordSetForLog.has("KY"),
          headerCrop: "top-28%, max-width-820px",
          hasLabTitleWords: ["KET", "QUA", "XET", "NGHIEM"].every(word => headerWordSetForLog.has(word))
        });

        // Ảnh gửi Gemini: render trực tiếp từ PDF ở scale 1.35.
        // Không thu nhỏ từ displayCanvas 1.8 xuống 1.0 vì sẽ làm mềm nét
        // chữ viết tay, dấu tick và số phân loại nhỏ.
        const aiViewport = page.getViewport({ scale: 1.35 });

        aiCanvas.width = Math.ceil(aiViewport.width);
        aiCanvas.height = Math.ceil(aiViewport.height);

        aiContext.fillStyle = "#ffffff";
        aiContext.fillRect(0, 0, aiCanvas.width, aiCanvas.height);

        const aiRenderStartedAt = Date.now();
        await page.render({
          canvasContext: aiContext,
          viewport: aiViewport
        } as any).promise;
        metrics.renderMs += Date.now() - aiRenderStartedAt;

        const aiEncodeStartedAt = Date.now();
        const base64 = aiCanvas.toDataURL("image/jpeg", 0.78);
        metrics.imageEncodeMs += Date.now() - aiEncodeStartedAt;

        return {
          pageNumber,
          detectedDocumentType: documentMarker === "STUDENT_START" ? "STUDENT" : documentMarker === "PATIENT_START" ? "ADULT_18" : undefined,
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

    // Phân loại loại PDF một lần sau khi OCR header hoàn tất. Loại hồ sơ
    // được suy ra từ marker đầu tiên đáng tin cậy, rồi gán thống nhất cho
    // toàn bộ trang để các bước xử lý tiếp theo không phải tự phân loại lại.
    const studentStartPages = validPages
      .filter(page => page.documentMarker === "STUDENT_START")
      .map(page => page.pageNumber);
    const adultStartPages = validPages
      .filter(page => page.documentMarker === "PATIENT_START")
      .map(page => page.pageNumber);

    // Mỗi PDF chỉ chứa một loại biểu mẫu. Nếu OCR nhận diện lẫn cả hai loại,
    // không tự chọn theo số lượng marker vì có thể làm sai toàn bộ dữ liệu.
    const hasStudentMarker = studentStartPages.length > 0;
    const hasAdultMarker = adultStartPages.length > 0;
    const detectedDocumentType: DocumentType =
      hasStudentMarker && hasAdultMarker
        ? "UNKNOWN"
        : hasStudentMarker
          ? "STUDENT"
          : hasAdultMarker
            ? "ADULT_18"
            : "UNKNOWN";

    for (const page of validPages) page.detectedDocumentType = detectedDocumentType;

    console.info("[KSK PDF Type Detection]", {
      detectedDocumentType,
      studentMarkers: studentStartPages,
      adultMarkers: adultStartPages,
      conflictingMarkers: hasStudentMarker && hasAdultMarker
    });

    /*
     * TỐI ƯU FOOTER OCR:
     * - Các hồ sơ trước: điểm kết thúc chính là trang ngay trước PATIENT_START
     *   kế tiếp, vì vậy không cần OCR footer các trang này.
     * - Chỉ hồ sơ cuối cùng không có PATIENT_START kế tiếp nên cần tìm patientEnd.
     * - Các hồ sơ trước kết thúc tại PATIENT_START kế tiếp; phần sau LAB_START bị loại.
     * - Quét hồ sơ cuối từ cuối PDF trở ngược; trên mỗi trang OCR vùng 40% tính từ mép trên.
     *
     * LAB_START là ranh giới giữa phiếu khám cần trích xuất và phần phụ lục.
     * Toàn bộ trang từ LAB_START đến trước PATIENT_START tiếp theo được loại.
     */
    const patientSegments = getPatientSegments(validPages);
    const finalSegment = patientSegments.length > 0
      ? patientSegments[patientSegments.length - 1]
      : undefined;

    // Không loại hàng loạt mọi trang từ LAB_START đến hết hồ sơ nữa.
    // Kết luận khám có thể nằm sau phần xét nghiệm/phụ lục; loại theo marker
    // LAB_START và tín hiệu tiêu đề xét nghiệm rõ ràng trên từng trang để tránh
    // làm mất trang kết luận. Không yêu cầu phải có trang xét nghiệm.
    for (const page of validPages) {
      if (page.documentMarker === "LAB_START") page.isLabPage = true;
      else if (classifyLabContent(page.headerText || "", "")) page.isLabPage = true;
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

    const isStudentPdf = detectedDocumentType === "STUDENT";
    const finalSegmentPages = finalSegment
      ? validPages.slice(finalSegment.start, finalSegment.end + 1)
      : [];
    // Học sinh: quét tối đa 7 trang cuối của segment cuối; người lớn giữ nguyên.
    const footerTargetPages: ValidPage[] = isStudentPdf
      ? finalSegmentPages.slice(-7).reverse()
      : finalSegmentPages.reverse();

    metrics.footerCandidatePages = footerTargetPages.length;

    const processFooter = async (
      validPage: ValidPage,
      ocrWorker: any
    ): Promise<void> => {
      const footerStartedAt = Date.now();
      const page = await pdf.getPage(validPage.pageNumber);

      const footerCanvas = document.createElement("canvas");
      const sourceCanvas = document.createElement("canvas");

      try {
        const footerContext = footerCanvas.getContext("2d", {
          willReadFrequently: true
        });

        const sourceContext = sourceCanvas.getContext("2d", {
          willReadFrequently: true
        });

        if (!footerContext || !sourceContext) {
          throw new Error("Trình duyệt không thể khởi tạo canvas OCR vùng kết luận.");
        }

        // Học sinh: kết luận thường nằm thấp hơn, OCR 60% phía dưới.
        // Người lớn giữ nguyên vùng 40% phía trên để tránh thay đổi logic cũ.
        const viewport = page.getViewport({ scale: 1.8 });

        sourceCanvas.width = Math.ceil(viewport.width);
        sourceCanvas.height = Math.ceil(viewport.height);

        sourceContext.fillStyle = "#ffffff";
        sourceContext.fillRect(0, 0, sourceCanvas.width, sourceCanvas.height);

        const renderStartedAt = Date.now();

        await page.render({
          canvasContext: sourceContext,
          viewport
        } as any).promise;

        metrics.renderMs += Date.now() - renderStartedAt;

        const footerSourceY = isStudentPdf
          ? Math.floor(sourceCanvas.height * 0.40)
          : 0;
        const footerSourceHeight = Math.max(
          1,
          Math.floor(sourceCanvas.height * (isStudentPdf ? 0.60 : 0.40))
        );

        const footerScale = Math.min(1, 1000 / sourceCanvas.width);

        footerCanvas.width = Math.max(
          1,
          Math.round(sourceCanvas.width * footerScale)
        );

        footerCanvas.height = Math.max(
          1,
          Math.round(footerSourceHeight * footerScale)
        );

        footerContext.fillStyle = "#ffffff";
        footerContext.fillRect(0, 0, footerCanvas.width, footerCanvas.height);

        footerContext.drawImage(
          sourceCanvas,
          0,
          footerSourceY,
          sourceCanvas.width,
          footerSourceHeight,
          0,
          0,
          footerCanvas.width,
          footerCanvas.height
        );

        // Chỉ lưu tín hiệu hình ảnh để tham khảo/debug.
        // Không dùng chữ ký hoặc dấu đỏ làm điều kiện kết thúc hồ sơ.
        const visualMarks = detectSignatureAndRedStamp(sourceCanvas);

        validPage.hasSignature = visualMarks.hasSignature;
        validPage.hasRedStamp = visualMarks.hasRedStamp;

        const footerOcrStartedAt = Date.now();

        try {
          const footerResult = await ocrWorker.recognize(footerCanvas);

          metrics.footerOcrCalls++;

          const conclusionRegionText = footerResult?.data?.text || "";
          const headerText = validPage.headerText || "";

          validPage.patientEnd = classifyPatientEnd(conclusionRegionText, headerText);

          console.debug("[KSK Final Patient Detection]", {
            page: validPage.pageNumber,
            patientEnd: validPage.patientEnd,
            isLabPage: validPage.isLabPage,
            hasSignature: visualMarks.hasSignature,
            hasRedStamp: visualMarks.hasRedStamp
          });
        } catch (ocrError) {
          console.warn(
            `Không OCR được vùng kết luận trang ${validPage.pageNumber}:`,
            ocrError
          );
        } finally {
          metrics.footerOcrMs += Date.now() - footerOcrStartedAt;
        }
      } finally {
        page.cleanup();

        sourceCanvas.width = 0;
        sourceCanvas.height = 0;
        footerCanvas.width = 0;
        footerCanvas.height = 0;

        metrics.pageProcessingMs += Date.now() - footerStartedAt;
      }
    };

    let footerProcessed = 0;
    let finalPatientEndFound = false;

    if (footerTargetPages.length > 0) {
      console.info(
        `[KSK Final Patient Detection] Bắt đầu quét ngược ${footerTargetPages.length} trang cuối hồ sơ (${isStudentPdf ? "học sinh: vùng dưới 60%, tối đa 7 trang" : "người lớn: vùng trên 40%"}).`
      );

      // Quét tuần tự từ trang cuối trở về đầu hồ sơ cuối.
      // Dùng một worker để có thể dừng chính xác ngay khi tìm thấy kết luận.
      const footerWorker = ocrWorkers[0];

      for (const validPage of footerTargetPages) {
        await processFooter(validPage, footerWorker);
        footerProcessed++;

        // patientEnd đầu tiên tìm thấy khi quét ngược chính là điểm kết thúc
        // cuối cùng của hồ sơ cuối. Không cần OCR các trang trước đó.
        if (validPage.patientEnd) {
          finalPatientEndFound = true;
          console.info(
            `[KSK Final Patient Detection] Đã tìm thấy điểm kết thúc tại trang PDF ${validPage.pageNumber}; dừng OCR footer.`
          );
          break;
        }
      }
    }

    console.info("[KSK Conclusion OCR Summary]", {
      finalPatientPages: footerTargetPages.length,
      detectedPdfType: validPages.find(page => page.detectedDocumentType)?.detectedDocumentType || "UNKNOWN",
      footerPagesActuallyProcessed: footerProcessed,
      finalPatientEndFound,
      footerOcrCalls: metrics.footerOcrCalls
    });

    /*
     * Kết quả phân đoạn:
     * - Hồ sơ trung gian: kết thúc ngay trước marker bắt đầu hồ sơ kế tiếp.
     * - Hồ sơ cuối: page.tsx có thể dùng patientEnd nếu nhận diện được kết luận.
     * - Chỉ hồ sơ cuối mới cần OCR bổ sung; không OCR footer toàn bộ PDF.
     */

  } finally {
    await Promise.allSettled(
      ocrWorkers.map(worker => worker.terminate())
    );

    await pdf.cleanup();
  }

  metrics.validPages = validPages.length;
  metrics.totalMs = Date.now() - totalStartedAt;

  console.groupCollapsed("[KSK Performance] PDF processing");
  console.table(metrics);
  console.groupEnd();

  return validPages.length > 0 ? [validPages] : [];
}
