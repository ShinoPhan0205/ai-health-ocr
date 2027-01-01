import { NextResponse } from "next/server";

// Hobby + Fluid Compute: tối đa 300 giây cho mỗi invocation.
export const maxDuration = 300;

// Phải thấp hơn đáng kể so với maxDuration của extract-dual vì một model
// có thể được gọi lại nhiều lần trong cùng một invocation.
const GEMINI_REQUEST_TIMEOUT_MS = 75_000;

const MALE_ONLY_SUPPRESS_FIELDS = [
  "TSBT_THAI_SAN",
  "TSBT_MA_BENH_THAI_SAN",
  "TSBT_TEN_THUOC_THAI_SAN",
  "KET_QUA_KHAM_SAN_PHU_KHOA",
  "KHAM_SAN_PHU_KHOA_PL"
] as const;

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

function safeDiagnosticMessage(value: unknown) {
  return String(value ?? "Lỗi không xác định")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_API_KEY]")
    .slice(0, 500);
}

async function fetchGeminiWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = GEMINI_REQUEST_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

export async function POST(req: Request) {
  // Endpoint không yêu cầu mật khẩu ứng dụng theo cấu hình sử dụng cá nhân.
  const routeStartedAt = Date.now();
  let diagnosticModelId = "UNKNOWN";
  let diagnosticModelName = "UNKNOWN";
  let requestPrepMs = 0;
  let geminiWaitMs = 0;
  let parseResultMs = 0;
  let normalizationMs = 0;
  let requestPageCount = 0;
  try {
    const requestParseStartedAt = Date.now();
    // 1. NHẬN THÊM docType TỪ FRONTEND
    const {
      pages,
      modelId,
      internalModelName,
      docType = "ADULT_18",
      patientRanges,
      internalTimeoutMs
    } = await req.json();
    if (!Array.isArray(pages) || pages.length === 0 || pages.length > 15) {
      return NextResponse.json({ error: "Danh sách trang không hợp lệ (mỗi lô cần từ 1 đến 15 trang)." }, { status: 400 });
    }
    if (modelId !== "MODEL_1" && modelId !== "MODEL_2") {
      return NextResponse.json({ error: "modelId không hợp lệ." }, { status: 400 });
    }
    if (docType !== "ADULT_18" && docType !== "STUDENT") {
      return NextResponse.json({ error: "docType không được hỗ trợ." }, { status: 400 });
    }
    if (docType === "STUDENT" && (!Array.isArray(patientRanges) || patientRanges.length === 0)) {
      return NextResponse.json({ error: "Hồ sơ học sinh bắt buộc phải có ranh giới MAIN_EXAM do KEY 3 phân loại." }, { status: 400 });
    }
    if (patientRanges !== undefined) {
      if (!Array.isArray(patientRanges) || patientRanges.length === 0) {
        return NextResponse.json({ error: "patientRanges không hợp lệ." }, { status: 400 });
      }
      for (const range of patientRanges) {
        const start = Number(range?.page_start);
        const end = Number(range?.page_end);
        const segmentIndex = Number(range?.segment_index);
        if (!Number.isInteger(segmentIndex) || segmentIndex < 0 || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end >= pages.length) {
          return NextResponse.json({ error: "Khoảng trang bệnh nhân do KEY 3 cung cấp không hợp lệ." }, { status: 400 });
        }
        if (range?.source_page_numbers !== undefined && (
          !Array.isArray(range.source_page_numbers) ||
          range.source_page_numbers.length !== end - start + 1 ||
          range.source_page_numbers.some((page: any) => !Number.isInteger(Number(page)) || Number(page) < 1)
        )) {
          return NextResponse.json({ error: "Danh sách trang PDF gốc của hồ sơ không khớp với ảnh được gửi cho M1/M2." }, { status: 400 });
        }
      }
    }
    for (const page of pages) {
      if (!page || typeof page.base64 !== "string" || !page.base64.includes(",")) {
        return NextResponse.json({ error: "Dữ liệu ảnh trang PDF không hợp lệ." }, { status: 400 });
      }
    }

    // Lựa chọn API Key và Model tương ứng (Giữ nguyên mô hình AI theo cấu hình của bạn)
    const isModel2 = modelId === "MODEL_2";
    const apiKey = isModel2 ? process.env.GEMINI_API_KEY_2 : process.env.GEMINI_API_KEY_1;
    const primaryModelName = isModel2 ? "gemini-3.5-flash-lite" : "gemini-3.1-flash-lite";
    const alternateModelName = isModel2 ? "gemini-3.1-flash-lite" : "gemini-3.5-flash-lite";
    const modelName = internalModelName === alternateModelName
      ? alternateModelName
      : primaryModelName;
    const modelFallbackUsed = modelName !== primaryModelName;
    diagnosticModelId = modelId;
    diagnosticModelName = modelName;
    const requestTimeoutMs = Number.isFinite(Number(internalTimeoutMs))
      ? Math.max(5_000, Math.min(GEMINI_REQUEST_TIMEOUT_MS, Number(internalTimeoutMs)))
      : GEMINI_REQUEST_TIMEOUT_MS;

    if (!apiKey) {
      return NextResponse.json(
        { error: `Chưa cấu hình ${isModel2 ? "GEMINI_API_KEY_2" : "GEMINI_API_KEY_1"} trong .env.local` },
        { status: 500 }
      );
    }

    // Không lặp metadata text trước từng ảnh. pageNumbers/patientRanges đã đủ để
    // xác định thứ tự ảnh và ranh giới hồ sơ, nên chỉ gửi phần ảnh nhị phân cho Gemini.
    const imageParts = pages.map((page: any) => ({
      inlineData: { mimeType: "image/jpeg", data: page.base64.split(",")[1] }
    }));
    requestPageCount = pages.length;
    requestPrepMs = Date.now() - requestParseStartedAt;

    // 2. CẤU HÌNH PROMPT VÀ JSON SCHEMA THEO TỪNG LOẠI HỒ SƠ
    let prompt = "";
    let responseSchema: any = null;

    if (docType === "STUDENT") {
      prompt = `Bạn là chuyên gia trích xuất dữ liệu hồ sơ khám sức khỏe HỌC SINH từ ảnh scan.
RANH GIỚI TỪNG HỒ SƠ ĐÃ ĐƯỢC KEY 3 PHÂN LOẠI TRÊN TOÀN BỘ PDF. KHÔNG ĐƯỢC TỰ CHIA LẠI, GỘP, TÁCH, ĐỔI THỨ TỰ HOẶC SUY ĐOÁN RANH GIỚI.
Các khoảng trang chính xác theo chỉ số ảnh trong request, bắt đầu từ 0:
${JSON.stringify(patientRanges)}

QUY TẮC BẮT BUỘC:
1. Trả về đúng một object cho MỖI segment_index được cung cấp, theo đúng thứ tự. Sao chép nguyên segment_index, page_start và page_end.
2. Mỗi hồ sơ bắt đầu bằng trang đầu của biểu mẫu “Giấy khám sức khỏe và khám sức khỏe định kỳ dùng cho người từ đủ 06 tuổi đến dưới 18 tuổi”. Các trang tiếp theo trong cùng biểu mẫu thuộc cùng học sinh cho đến khi kết thúc phiếu khám chính.
3. KEY 3 đã cung cấp danh sách ảnh MAIN_EXAM riêng cho từng hồ sơ. Các trang PDF gốc có thể không liền nhau do scan đảo trang; chỉ đọc ảnh trong khoảng batch của đúng segment, không lấy trang xen giữa thuộc hồ sơ khác.
4. Hai model đọc độc lập cùng ảnh gốc. Không sao chép, suy đoán hoặc giả định kết quả của model còn lại.
5. Đọc tất cả các trang của hồ sơ. Giữ nguyên thông tin viết tay, dấu tick, ô được đánh dấu, chữ viết tắt, dấu mộc và kết luận. Không bỏ trống trường nếu ảnh có nội dung đọc được.
6. Nếu trường không có trên các ảnh đã gán cho hồ sơ hoặc không thể đọc chắc chắn, trả chuỗi rỗng. Tuyệt đối không mượn thông tin từ ảnh/segment khác. Không tự tính tuổi, BMI, không suy ra giới tính, nhóm máu hoặc địa chỉ từ thông tin khác. Không tự điền mặc định.
7. Số định danh, điện thoại, mã cơ sở giáo dục phải là chuỗi để giữ số 0 ở đầu. Ngày tháng dùng DD/MM/YYYY nếu đọc được.
8. Với câu hỏi Có/Không, đọc dấu đánh dấu thực tế; không tự coi ô trống là Có. Nếu không xác định được dấu, để trống.
9. KẾT LUẬN CHUNG phải chép đúng nội dung mục “Tình trạng sức khỏe; mắc các bệnh, tật (nếu có)”/“Kết luận chung” trên phiếu. Không thay thế bằng chẩn đoán tự suy luận.
10. Nếu phiếu xác nhận có tiền sử bệnh tật, ghi đúng “Có tiền sử bệnh tật” vào MEDICAL_HISTORY_NOTE; không ghi chi tiết bệnh. Nếu không có xác nhận thì để trống. Nội dung chuyển cơ sở khám chữa bệnh chỉ ghi khi có chỉ định rõ trên phiếu.
11. Phân biệt đúng chuyên khoa: bệnh khác về mắt; bệnh khác Tai-Mũi-Họng; hàm trên; hàm dưới; bệnh khác Răng-Hàm-Mặt. Không đưa ghi chú răng vào trường mắt.
12. Không trả về trường facilityName/examinationDate hoặc các trường ngoài schema.
Chỉ trả về JSON theo schema.`;

      prompt += `\n\nTRƯỜNG SO_KHAM_BENH: Đọc toàn bộ số khám bệnh ở góc bên trái phía trên của trang đầu tiên mỗi phiếu học sinh. Giữ nguyên đầy đủ chữ số, số 0 ở đầu và ký tự đi kèm nếu có; không tự thêm khoảng trắng hoặc ký tự phân cách. Chỉ trả về chuỗi rỗng khi không thể xác định chắc chắn.`;

      responseSchema = {
        type: "ARRAY",
        description: "Mỗi phần tử là dữ liệu của đúng một hồ sơ học sinh đã được KEY 3 xác định ranh giới",
        items: {
          type: "OBJECT",
          properties: {
            segment_index: { type: "INTEGER" },
            page_start: { type: "INTEGER" },
            page_end: { type: "INTEGER" },
            SO_KHAM_BENH: { type: "STRING", description: "Toàn bộ số khám bệnh ở góc bên trái phía trên trang đầu tiên, giữ nguyên cả số 0 ở đầu và ký tự đi kèm nếu có" },
            idNumber: { type: "STRING" },
            fullName: { type: "STRING" },
            gender: { type: "STRING" },
            dateOfBirth: { type: "STRING" },
            age: { type: "STRING" },
            ethnicity: { type: "STRING" },
            idIssueDate: { type: "STRING" },
            idIssuePlace: { type: "STRING" },
            phone: { type: "STRING" },
            province: { type: "STRING" },
            ward: { type: "STRING" },
            addressDetail: { type: "STRING" },
            bloodGroup: { type: "STRING" },
            schoolCode: { type: "STRING" },
            height: { type: "STRING" },
            weight: { type: "STRING" },
            bmi: { type: "STRING" },
            pulse: { type: "STRING" },
            bloodPressure: { type: "STRING" },
            visionRightWithoutGlasses: { type: "STRING" },
            visionLeftWithoutGlasses: { type: "STRING" },
            visionRightWithGlasses: { type: "STRING" },
            visionLeftWithGlasses: { type: "STRING" },
            eyeOtherDiseases: { type: "STRING" },
            entOtherDiseases: { type: "STRING" },
            hearingLeftNormalSpeech: { type: "STRING" },
            hearingRightNormalSpeech: { type: "STRING" },
            hearingLeftWhisperedSpeech: { type: "STRING" },
            hearingRightWhisperedSpeech: { type: "STRING" },
            upperJawExamination: { type: "STRING" },
            lowerJawExamination: { type: "STRING" },
            dentalOtherDiseases: { type: "STRING" },
            prolongedSadnessAnxietyInsomniaNote: { type: "STRING" },
            abnormalBehaviorSelfHarmRiskNote: { type: "STRING" },
            KET_LUAN_CHUNG: { type: "STRING", description: "Giữ nguyên nội dung kết luận; nếu có nhiều phát hiện độc lập, đặt mỗi phát hiện trên một dòng riêng bằng ký tự xuống dòng, không gộp thành một dòng." },
            MEDICAL_HISTORY_NOTE: { type: "STRING" },
            referToFacilityDetail: { type: "STRING" }
          },
          required: ["segment_index", "page_start", "page_end", "fullName"]
        }
      };
    } else {
      prompt = Array.isArray(patientRanges)
        ? `Bạn là chuyên gia trích xuất dữ liệu hồ sơ khám sức khỏe người lớn từ ảnh scan.
RANH GIỚI BỆNH NHÂN ĐÃ ĐƯỢC KEY 3 PHÂN LOẠI PDF VÀ BACKEND KIỂM TRA TRƯỚC. KHÔNG ĐƯỢC TỰ CHIA LẠI, GỘP, TÁCH, ĐỔI THỨ TỰ HOẶC SUY ĐOÁN RANH GIỚI.
Các khoảng trang dưới đây là CHÍNH XÁC và tính theo chỉ số ảnh trong request, bắt đầu từ 0:
${JSON.stringify(patientRanges)}
YÊU CẦU TRÍCH XUẤT VÀ ĐỌC KHÁM LÂM SÀNG:
1. Trả về đúng một object cho MỖI segment_index được cung cấp, theo đúng thứ tự danh sách.
2. segment_index phải được sao chép nguyên vẹn; page_start/page_end phải giữ đúng khoảng ảnh trong batch. source_page_numbers trong yêu cầu là số trang PDF gốc theo đúng thứ tự ảnh và có thể không liền nhau.
3. Chỉ đọc ảnh thuộc đúng segment. Không lấy dữ liệu từ segment khác hoặc ảnh xen kẽ thuộc bệnh nhân khác; nếu hồ sơ thiếu trang chứa một trường thì để trường đó rỗng, không mượn dữ liệu.
4. Hai model hoạt động độc lập, tự đọc ảnh gốc; không giả định hoặc sao chép kết quả của model còn lại.
5. Đọc lần lượt TẤT CẢ ảnh được cung cấp trong segment. Danh sách MAIN_EXAM do KEY 3 xác định có thể không liền nhau trong PDF gốc. Không tự chia lại, kéo dài ranh giới hoặc lấy trang xen giữa thuộc bệnh nhân khác. Không bỏ qua phần khám lâm sàng, dấu mộc, chữ viết tay, dấu tick, số phân loại hoặc kết luận ở bất kỳ ảnh nào được cung cấp.
6. Không để trống trường nếu trên ảnh có nội dung đọc được. Nếu thực sự không có nội dung hoặc không thể đọc sau khi đã xem kỹ thì mới trả chuỗi rỗng. Không tự bịa dữ liệu.
7. Không dùng họ tên làm căn cứ thay đổi ranh giới.
8. Đọc đầy đủ các câu hỏi tiền sử gia đình và tiền sử bản thân TSGD_* và TSBT_*. Với Có/Không, đọc dấu đánh dấu thực tế. Nếu biểu mẫu quy định mặc định là Không và không có dấu xác nhận Có thì dùng Không; nếu không xác định được dấu thì để trống.
9. ĐỌC DẤU MỘC VÀ KẾT LUẬN THEO TỪNG CHUYÊN KHOA: phân biệt câu đóng dấu/in sẵn “HIỆN TẠI CHƯA PHÁT HIỆN BẤT THƯỜNG” với phần bác sĩ ghi thêm bằng tay hoặc đánh dấu khác. Nếu chỉ có dấu bình thường và không có kết luận bất thường bổ sung, ghi kết quả là “Hiện tại chưa phát hiện bất thường” và phân loại 1. Nếu có bất kỳ kết luận cụ thể nào khác dấu mộc (ví dụ tật khúc xạ, mất răng, tổn thương hoặc bệnh lý), phải ghi nhận kết luận đó; không được bỏ qua để giữ câu dấu mộc, cũng không tự động gán phân loại 1.
10. Với từng chuyên khoa, đọc số phân loại đúng ở ô/cột phân loại tương ứng của chính chuyên khoa đó (mã 1–5). Không lấy phân loại của chuyên khoa khác hoặc một số 1 đóng sẵn ở vị trí khác. Nếu có kết luận bất thường nhưng không đọc chắc được số phân loại thì để trống phân loại, không đoán.
11. PHÂN LOẠI SỨC KHỎE CHUNG: đọc dấu/kết luận chung và số phân loại chung trên biểu mẫu. Chỉ đặt phân loại 1 khi kết luận chung thực sự chỉ là bình thường/chưa phát hiện bất thường và không có phát hiện cụ thể bổ sung. Nếu có phát hiện cụ thể thì phải đọc phân loại chung thực tế; không tự gán 1.
12. GIẢI NGHĨA CHỮ VIẾT TẮT THEO NGỮ CẢNH Y KHOA VÀ CHUYÊN KHOA. Không chép máy móc chữ viết tắt nếu ý nghĩa rõ ràng. Ví dụ trong mục Răng-Hàm-Mặt, “Mất R36, R46” phải chuẩn hóa thành “Mất răng 36, răng 46”; R36/R46 là ký hiệu răng theo sơ đồ nha khoa, tuyệt đối không phải bệnh về mắt. Không đưa mã răng Rxx hoặc nội dung răng vào BENH_KHAC_MAT/KHAM_MAT_PL. Các nội dung về mắt như tật khúc xạ phải nằm ở BENH_KHAC_MAT; nội dung răng-hàm-mặt phải nằm ở HAM_TREN, HAM_DUOI hoặc BENH_KHAC_RANG_HAM_MAT tùy vị trí ghi trên biểu mẫu.
17. RĂNG-HÀM-MẶT - ĐỌC ĐẦY ĐỦ TỪNG PHÁT HIỆN VÀ TẤT CẢ MÃ RĂNG: đọc kỹ các dòng Hàm trên, Hàm dưới, Bệnh khác và kết luận Răng-Hàm-Mặt. Chép đủ mọi tình trạng nhìn thấy, gồm nhưng không giới hạn: mất răng, chân răng/chân, sâu răng, răng lung lay, viêm/nha chu và các ghi chú khác. Không rút gọn chỉ còn “mất răng” nếu phiếu ghi tình trạng khác. Nếu một phát hiện liệt kê nhiều số răng, phải giữ TẤT CẢ số theo đúng thứ tự (ví dụ “Chân răng 16, 25, 26, 45” phải giữ đủ 16, 25, 26, 45); không chỉ lấy số đầu/cuối, không gộp các tình trạng khác nhau vào cùng một nhãn chẩn đoán. Giữ đúng vị trí trường, không tự suy diễn loại bệnh hoặc thêm mã răng không nhìn thấy. Ví dụ không có thông tin gì mục răng hàm mặt thì mặc định là "Hiện tại chưa phát hiện bất thường"
18. Trường thông tin SO_KHAM_BENH là số tiến tới với cùng một kiểu mẫu, ví dụ hồ sơ đầu tiên là "51704/GKSK-52208/26" thì hồ sơ tiếp theo là "517045/GKSK-52208/26" cứ như vậy cho đến hết file. Nếu hồ sơ đầu tiên không phân biệt được hoặc kết quả 2 AI không đồng nhất thì khi nào có kết quả đồng nhất sẽ lấy số đó làm mốc để xác định cho các hồ sơ còn lại.
13. Khi chuẩn hóa chữ viết tắt, phải giữ nguyên ý nghĩa lâm sàng, vị trí giải phẫu, bên trái/phải và mã răng. Chỉ khai triển khi ngữ cảnh đủ rõ; không tự suy diễn chẩn đoán hoặc thêm bệnh không có trên ảnh.
14. Bốn trường thính lực TAI_TRAI_NOI_THUONG, TAI_PHAI_NOI_THUONG, TAI_TRAI_NOI_THAM, TAI_PHAI_NOI_THAM sẽ do hệ thống áp dụng mặc định sau trích xuất; không tự suy đoán các giá trị này từ số OCR nhầm.
15. Chỉ điền MA_CSKCB, MA_GTIN_CSKCB, NGAY_VAO khi đọc được từ hồ sơ.
16. NHẬN DIỆN NÉT GẠCH CHÉO VÀ DẤU ĐÁNH DẤU BÌNH THƯỜNG (BT) - BẮT BUỘC ĐỌC BẰNG HÌNH ẢNH:

- Không chỉ đọc chữ viết tay theo từng dòng riêng lẻ. Phải quan sát toàn bộ bố cục biểu mẫu, các đường kẻ, nét bút và dấu đánh dấu của bác sĩ.

- Đặc biệt chú ý các nét gạch chéo dài, nét thẳng hoặc nét bút liên tục chạy xuyên qua nhiều dòng khám chuyên khoa. Đây có thể là cách bác sĩ đánh dấu một nhóm mục khám bình thường mà không cần ghi nội dung riêng vào từng dòng.

- Khi phát hiện nét gạch chéo đi kèm chữ viết tắt "BT" (Bình thường), dấu mộc "HIỆN TẠI CHƯA PHÁT HIỆN BẤT THƯỜNG" hoặc dấu xác nhận bình thường khác, phải kiểm tra mối liên hệ giữa dấu đó và toàn bộ các dòng nằm trong phạm vi được đánh dấu.

- Nếu xác định nét gạch và dấu BT dùng để xác nhận bình thường cho nhiều dòng, phải áp dụng kết quả cho TẤT CẢ các mục khám thuộc phạm vi xác nhận, không chỉ dòng có chữ BT hoặc dòng có dấu mộc.

- Với từng mục được xác nhận bình thường:
  + Trường kết quả: "Hiện tại chưa phát hiện bất thường".
  + Trường phân loại tương ứng: "1".

- KHAI TRIỂN CHỮ VIẾT TẮT "BT" - BẮT BUỘC: Khi chữ viết tay "BT" đọc được rõ và nằm trong ô kết quả khám, hiểu là "Bình thường" và ghi vào trường kết quả đúng chuyên khoa bằng câu đầy đủ "Hiện tại chưa phát hiện bất thường"; không để nguyên "BT" và không bỏ trống chỉ vì bác sĩ viết tắt. Nếu "BT" nằm cạnh nét gạch chéo/dấu nối, chỉ áp dụng cho dòng hoặc nhóm dòng mà vị trí nét bút xác nhận rõ ràng. Không lan kết quả BT sang chuyên khoa khác hoặc toàn bộ biểu mẫu khi phạm vi không chắc chắn.

- CÁC CHỮ VIẾT TẮT Y KHOA KHÁC: Chỉ khai triển khi cách viết và ngữ cảnh chuyên khoa xác định rõ một nghĩa duy nhất; giữ nguyên chữ viết tắt nếu còn mơ hồ, không tự suy ra bệnh hoặc kết luận mới. Không để chữ viết tắt rõ nghĩa làm mất thông tin trong trường kết quả.

- Phải đối chiếu vị trí thực tế của nét bút với từng dòng và từng chuyên khoa. Không được bỏ sót các dòng nằm trong phạm vi đánh dấu chỉ vì chúng không có chữ viết tay riêng.

- ƯU TIÊN PHÁT HIỆN BẤT THƯỜNG CỤ THỂ: Nếu một dòng có nội dung bất thường riêng do bác sĩ ghi, ví dụ "hen suyễn" ở mục Hô hấp, phải giữ nguyên nội dung bất thường và phân loại thực tế của dòng đó. Không được ghi đè thành bình thường chỉ vì có nét gạch chéo đi qua khu vực này.

- Không mặc định mọi nét gạch chéo đều mang ý nghĩa bình thường. Chỉ áp dụng khi có đủ bằng chứng về hình dạng nét bút, phạm vi đánh dấu và dấu hiệu xác nhận BT.

- Nếu không xác định chắc chắn nét gạch áp dụng cho dòng nào, không tự suy diễn. Để trống thông tin chưa xác định để người dùng kiểm tra.
Chỉ trả về JSON theo schema, không kèm giải thích.`
        : `Bạn là chuyên gia đọc hồ sơ khám sức khỏe người lớn từ ảnh scan.
NHIỆM VỤ: đọc các ảnh trong lô và nhóm các trang thuộc cùng một bệnh nhân, sau đó trích xuất thông tin.
QUY TẮC: page_start/page_end là chỉ số ảnh trong lô từ 0; không dùng số trang in trên biểu mẫu; không gộp chỉ vì trùng họ tên; không bịa dữ liệu; trả về JSON đúng schema.`;

    if (docType === "ADULT_18") {
      // Bố cục giữa các phiếu người lớn có thể lệch hoặc thay đổi; yêu cầu AI
      // định vị theo nhãn/nhóm nội dung thay vì giả định tọa độ cố định.
      prompt += `

NGUYÊN TẮC ĐỌC PHIẾU NGƯỜI LỚN VỚI BỐ CỤC KHÔNG ĐỒNG NHẤT:
- Không giả định một trường luôn nằm tại cùng tọa độ hoặc cùng số dòng giữa các phiếu.
- Xác định trường bằng nhãn nhìn thấy trên ảnh, tiêu đề nhóm, quan hệ trái/phải/trên/dưới và các dòng trong cùng bảng.
- Chỉ lấy giá trị nằm trong cùng nhóm với nhãn. Không lấy giá trị từ bảng xét nghiệm, trang phụ lục hoặc chuyên khoa kế bên chỉ vì chúng ở gần nhau.
- Với trang có bảng, đọc tiêu đề cột và tên dòng trước khi đọc giá trị; không ghép giá trị của dòng này sang dòng khác.
- Với ô Có/Không hoặc ô phân loại, chỉ ghi kết quả khi nhìn thấy dấu đánh dấu đủ rõ và thuộc đúng ô; nếu không chắc chắn để chuỗi rỗng.
- Với chữ viết tay, dấu mộc và chữ ký, ưu tiên nội dung nằm trong vùng của đúng chuyên khoa; không coi nét gạch/chữ ký chạy qua nhiều dòng là giá trị của từng dòng nếu chưa xác định được phạm vi.
- Nếu cùng một nhãn xuất hiện nhiều lần, bắt buộc dùng tiêu đề nhóm để phân biệt; không chọn lần xuất hiện đầu tiên một cách máy móc.
- Nếu không thể xác định chắc chắn trường hoặc nhóm, để trống trường đó. Tuyệt đối không điền giá trị dự đoán.
`;
    }

    if (docType === "ADULT_18") {
      prompt += `

QUY TẮC RIÊNG CHO KET_LUAN_BENH VÀ CAC_BENH_TAT_NEU_CO:
- Đọc trực tiếp vùng kết luận trên PDF trước, bao gồm chữ viết tay, dấu mộc và ghi chú bác sĩ. KET_LUAN_BENH phải phản ánh nội dung thực tế ở vùng kết luận; không tự tạo danh sách bằng cách chép toàn bộ các trường chuyên khoa lên đây.
- Không đối chiếu ngược hoặc bổ sung từ các trường khám chuyên khoa, tiền sử hay thuốc đang điều trị. Không suy ra kết luận từ những trường đó.
- Chỉ chuẩn hóa nội dung đọc được ngay trong vùng kết luận theo các mẫu đã cho: “thừa cân”; “thiếu máu đẳng sắc nhẹ”; “mất răng” kèm số răng; “chân răng” kèm số răng; “mổ lấy thai” kèm số lần. Nếu nội dung ghi tay không khớp mẫu, giữ nguyên ý đọc được, không ép vào mẫu gần giống.
- Mỗi phát hiện chỉ ghi một lần; các phát hiện độc lập trong vùng kết luận đặt trên dòng riêng. Không thêm bệnh nền nếu vùng kết luận không ghi.
`;
    }

    // Thêm responseSchema cho ADULT_18 để Gemini ép khung JSON chuẩn 100%, chống lỗi gãy mảng hoặc mất dữ liệu ở người cuối
      responseSchema = {
        type: "ARRAY",
        description: "Danh sách hồ sơ khám sức khỏe người lớn",
        items: {
          type: "OBJECT",
          properties: {
            segment_index: { type: "INTEGER", description: "Mã segment KEY 3 cung cấp; phải giữ nguyên" },
            page_start: { type: "INTEGER", description: "Trang bắt đầu (tính từ 0)" },
            page_end: { type: "INTEGER", description: "Trang kết thúc (tính từ 0)" },
            MA_CSKCB: { type: "STRING", description: "Mã cơ sở khám bệnh, chữa bệnh gồm 05 ký tự nếu có trên hồ sơ" },
            MA_GTIN_CSKCB: { type: "STRING", description: "Mã cơ sở khám bệnh, chữa bệnh theo chuẩn GLN gồm 13 ký tự nếu có trên hồ sơ" },
            NGAY_VAO: { type: "STRING", description: "Ngày khám sức khỏe, định dạng DD/MM/YYYY nếu đọc được" },
            HO_TEN: { type: "STRING", description: "Họ và tên viết hoa" },
            GIOI_TINH: { type: "STRING", description: "Nam hoặc Nữ" },
            NGAY_SINH: { type: "STRING", description: "DD/MM/YYYY" },
            MA_DAN_TOC: { type: "STRING", description: "Mặc định Kinh" },
            SO_CCCD: { type: "STRING" },
            NGAYCAP_CCCD: { type: "STRING" },
            NOICAP_CCCD: { type: "STRING" },
            DIA_CHI: { type: "STRING" },
            NOI_LAM_VIEC_HOC_TAP: { type: "STRING" },
            DIEN_THOAI: { type: "STRING" },
            NHOM_MAU: { type: "STRING" },
            CHIEU_CAO: { type: "STRING" },
            CAN_NANG: { type: "STRING" },
            CHI_SO_BMI: { type: "STRING" },
            MACH: { type: "STRING" },
            HUYET_AP: { type: "STRING" },
            KHAM_THE_LUC_PL: { type: "STRING", description: "1-5" },
            NOI_KHOA_TUAN_HOAN: { type: "STRING", description: "Kết luận nội khoa chuyên khoa tuần hoàn; đọc cả dấu mộc và ghi chú bác sĩ." },
            NOI_KHOA_TUAN_HOAN_PL: { type: "STRING", description: "Phân loại tuần hoàn 1-5 theo dấu/ô đánh dấu của bác sĩ." },
            NOI_KHOA_HO_HAP: { type: "STRING", description: "Kết luận nội khoa hô hấp; đọc cả dấu mộc và ghi chú bác sĩ." },
            NOI_KHOA_HO_HAP_PL: { type: "STRING", description: "Phân loại hô hấp 1-5 theo dấu/ô đánh dấu của bác sĩ." },
            NOI_KHOA_TIEU_HOA: { type: "STRING", description: "Kết luận nội khoa tiêu hóa; đọc cả dấu mộc và ghi chú bác sĩ." },
            NOI_KHOA_TIEU_HOA_PL: { type: "STRING", description: "Phân loại tiêu hóa 1-5 theo dấu/ô đánh dấu của bác sĩ." },
            NOI_KHOA_THAN_TN_SD: { type: "STRING" },
            NOI_KHOA_THAN_TIETNIEU_PL: { type: "STRING" },
            NOI_KHOA_NOI_TIET: { type: "STRING" },
            NOI_KHOA_NOI_TIET_PL: { type: "STRING" },
            NOI_KHOA_CO_XUONG_KHOP: { type: "STRING" },
            NOI_KHOA_CO_XUONG_KHOP_PL: { type: "STRING" },
            NOI_KHOA_THAN_KINH: { type: "STRING" },
            NOI_KHOA_THAN_KINH_PL: { type: "STRING" },
            NOI_KHOA_TAM_THAN: { type: "STRING" },
            NOI_KHOA_TAM_THAN_PL: { type: "STRING" },
            KET_QUA_KHAM_NGOAI_KHOA: { type: "STRING", description: "Kết luận khám ngoại khoa; phải đọc dấu mộc và mọi kết luận viết tay bổ sung." },
            KHAM_NGOAI_KHOA_PL: { type: "STRING", description: "Phân loại ngoại khoa 1-5 theo ô bác sĩ đánh dấu." },
            KET_QUA_KHAM_DA_LIEU: { type: "STRING", description: "Kết luận khám da liễu; đọc dấu mộc và ghi chú bất thường viết tay." },
            KHAM_DA_LIEU_PL: { type: "STRING", description: "Phân loại da liễu 1-5 theo ô bác sĩ đánh dấu." },
            KHONG_KINH_MAT_PHAI: { type: "STRING" },
            KHONG_KINH_MAT_TRAI: { type: "STRING" },
            CO_KINH_MAT_PHAI: { type: "STRING" },
            CO_KINH_MAT_TRAI: { type: "STRING" },
            BENH_KHAC_MAT: { type: "STRING", description: "Chỉ ghi bệnh/kết luận thuộc chuyên khoa Mắt, ví dụ tật khúc xạ. Không ghi mất răng hoặc mã răng Rxx." },
            KHAM_MAT_PL: { type: "STRING", description: "Phân loại khám Mắt 1-5, đọc đúng ô phân loại của chuyên khoa Mắt." },
            TAI_TRAI_NOI_THUONG: { type: "STRING" },
            TAI_PHAI_NOI_THUONG: { type: "STRING" },
            TAI_TRAI_NOI_THAM: { type: "STRING" },
            TAI_PHAI_NOI_THAM: { type: "STRING" },
            BENH_KHAC_TAI_MUI_HONG: { type: "STRING" },
            KHAM_TAI_MUI_HONG_PL: { type: "STRING" },
            HAM_TREN: { type: "STRING", description: "Kết quả khám hàm trên thuộc chuyên khoa Răng-Hàm-Mặt. Chép đủ mọi phát hiện và tất cả số răng theo đúng thứ tự; phân biệt rõ chân răng, sâu răng, mất răng và các tình trạng khác, không rút gọn thành một chẩn đoán." },
            HAM_DUOI: { type: "STRING", description: "Kết quả khám hàm dưới thuộc chuyên khoa Răng-Hàm-Mặt. Chép đủ mọi phát hiện và tất cả số răng theo đúng thứ tự; phân biệt rõ chân răng, sâu răng, mất răng và các tình trạng khác, không rút gọn thành một chẩn đoán." },
            BENH_KHAC_RANG_HAM_MAT: { type: "STRING", description: "Bệnh/kết luận khác thuộc Răng-Hàm-Mặt. Giữ đầy đủ mọi loại tình trạng và tất cả mã/số răng theo đúng thứ tự; R36/R46 là ký hiệu răng và chỉ chuyển thành 'răng 36/răng 46', không tự kết luận là mất răng nếu phiếu không ghi mất." },
            KHAM_RANG_HAM_MAT_PL: { type: "STRING", description: "Phân loại khám Răng-Hàm-Mặt 1-5, đọc đúng ô phân loại của chuyên khoa này." },
            PHAN_LOAI_SK: { type: "STRING", description: "Phân loại sức khỏe chung 1-5 theo kết luận và dấu/ô bác sĩ đánh dấu; không mặc định 1 nếu có phát hiện cụ thể." },
            KET_LUAN_BENH: { type: "STRING", description: "Kết luận chung; đọc cả dấu mộc bình thường và mọi kết luận cụ thể/viết tay bổ sung. Không bỏ mất phát hiện bất thường nằm cạnh dấu mộc. Giữ nguyên nội dung; nếu có nhiều phát hiện độc lập, đặt mỗi phát hiện trên một dòng riêng bằng ký tự xuống dòng, không gộp thành một dòng." },
            CAC_BENH_TAT_NEU_CO: { type: "STRING", description: "Các bệnh/tật được ghi cụ thể; chuẩn hóa viết tắt theo đúng ngữ cảnh, giữ nguyên ý nghĩa y khoa. Nếu có nhiều phát hiện độc lập, đặt mỗi phát hiện trên một dòng riêng bằng ký tự xuống dòng, không gộp thành một dòng." },

            // Tiền sử gia đình và tiền sử bản thân theo đúng biểu mẫu Excel.
            TSGD_MAC_BENH: { type: "STRING", description: "Gia đình có ai mắc các bệnh được liệt kê không; Có/Không" },
            TSGD_MA_BENH: { type: "STRING", description: "Tên bệnh của người thân trong gia đình nếu có" },
            TSBT_BENH_TRONG_5_NAM_QUA: { type: "STRING", description: "Có bệnh hay bị thương trong 5 năm qua; Có/Không" },
            TSBT_BENH_THAN_KINH: { type: "STRING", description: "Có bệnh thần kinh hay bị thương ở đầu; Có/Không" },
            TSBT_BENH_MAT: { type: "STRING", description: "Có bệnh mắt hoặc giảm thị lực (trừ đeo kính thuốc); Có/Không" },
            TSBT_BENH_TAI: { type: "STRING", description: "Có bệnh ở tai, giảm sức nghe hoặc thăng bằng; Có/Không" },
            TSBT_BENH_TIM: { type: "STRING", description: "Có bệnh ở tim, nhồi máu cơ tim hoặc bệnh tim mạch khác; Có/Không" },
            TSBT_PHAU_THUAT_TIM: { type: "STRING", description: "Đã phẫu thuật can thiệp tim-mạch; Có/Không" },
            TSBT_TANG_HUYET_AP: { type: "STRING", description: "Có tăng huyết áp; Có/Không" },
            TSBT_KHO_THO: { type: "STRING", description: "Có khó thở; Có/Không" },
            TSBT_BENH_PHOI: { type: "STRING", description: "Có bệnh phổi, hen, khí phế thũng hoặc viêm phế quản mạn tính; Có/Không" },
            TSBT_BENH_THAN: { type: "STRING", description: "Có bệnh thận hoặc lọc máu; Có/Không" },
            TSBT_NGHIEN_RUOU: { type: "STRING", description: "Có nghiện rượu, bia; Có/Không" },
            TSBT_DAI_THAO_DUONG: { type: "STRING", description: "Có đái tháo đường hoặc kiểm soát tăng đường huyết; Có/Không" },
            TSBT_BENH_TAM_THAN: { type: "STRING", description: "Có bệnh tâm thần; Có/Không" },
            TSBT_MAT_Y_THUC: { type: "STRING", description: "Có mất ý thức hoặc rối loạn ý thức; Có/Không" },
            TSBT_NGAT: { type: "STRING", description: "Có ngất hoặc chóng mặt; Có/Không" },
            TSBT_BENH_TIEU_HOA: { type: "STRING", description: "Có bệnh tiêu hóa; Có/Không" },
            TSBT_ROI_LOAN_GIAC_NGU: { type: "STRING", description: "Có rối loạn giấc ngủ, ngừng thở khi ngủ, ngủ rũ hoặc ngáy to; Có/Không" },
            TSBT_TAI_BIEN: { type: "STRING", description: "Có tai biến mạch máu não hoặc liệt; Có/Không" },
            TSBT_BENH_COT_SONG: { type: "STRING", description: "Có bệnh hoặc tổn thương cột sống; Có/Không" },
            TSBT_RUOU_THUONG_XUYEN: { type: "STRING", description: "Có sử dụng rượu thường xuyên, liên tục; Có/Không" },
            TSBT_MA_TUY: { type: "STRING", description: "Có sử dụng ma túy hoặc chất gây nghiện; Có/Không" },
            TSBT_BENH_KHAC: { type: "STRING", description: "Có bệnh khác; Có/Không" },
            TSBT_MA_BENH_KHAC: { type: "STRING", description: "Tên bệnh khác theo ICD-10 nếu có" },
            TSBT_DANG_DIEU_TRI_BENH: { type: "STRING", description: "Hiện tại có đang điều trị bệnh gì không; Có/Không" },
            TSBT_MA_BENH: { type: "STRING", description: "Tên bệnh tiền sử bản thân theo ICD-10 nếu có" },
            TSBT_TEN_THUOC_LIEU_LUONG: { type: "STRING", description: "Thuốc đang sử dụng và liều lượng" },
            TSBT_THAI_SAN: { type: "STRING", description: "Tiền sử thai sản; Có/Không hoặc nội dung ghi trên biểu mẫu" },
            TSBT_MA_BENH_THAI_SAN: { type: "STRING", description: "Tên bệnh thai sản theo ICD-10 nếu có" },
            TSBT_TEN_THUOC_THAI_SAN: { type: "STRING", description: "Thuốc đang sử dụng điều trị bệnh thai sản" },
            KET_QUA_KHAM_SAN_PHU_KHOA: { type: "STRING", description: "Kết quả khám sản phụ khoa" },
            KHAM_SAN_PHU_KHOA_PL: { type: "STRING", description: "Phân loại kết quả khám sản phụ khoa, mã 1-5" }
          },
          required: patientRanges ? ["segment_index", "page_start", "page_end", "HO_TEN"] : ["page_start", "page_end", "HO_TEN"]
        }
      };
    }

    // 3. GỌI API GEMINI
    if (docType === "ADULT_18") {
      prompt += `\n\nTRƯỜNG SO_KHAM_BENH: Đọc TOÀN BỘ mã khám bệnh ở góc bên trái phía trên của trang đầu tiên mỗi phiếu khám. Mã có thể gồm phần số viết tay nối liền với phần mã in/đánh máy phía sau; phải ghép và trả về đầy đủ cả hai phần, không chỉ phần viết tay. Ví dụ nếu phiếu ghi phần viết tay "47590" và mã phía sau "GKSK-52208/26" thì kết quả bắt buộc là "47590GKSK-52208/26". Giữ nguyên đầy đủ chữ số/ký tự, dấu gạch ngang, dấu gạch chéo và số 0 ở đầu; không tự thêm khoảng trắng hoặc ký tự phân cách. Nếu một ký tự không chắc chắn, ưu tiên đọc từ ảnh và chỉ trả về chuỗi rỗng khi không thể xác định.`;
      responseSchema.items.properties.SO_KHAM_BENH = {
        type: "STRING",
        description: "Toàn bộ mã khám bệnh ở góc bên trái phía trên trang đầu tiên, gồm cả phần viết tay và mã in phía sau, ví dụ 47590GKSK-52208/26"
      };
    }

    const requestBody: any = {
      contents: [{ parts: [{ text: prompt }, ...imageParts] }],
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json",
        responseSchema: responseSchema
      },
      safetySettings: [
        { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
      ]
    };

    diagnosticModelName = modelName;
    const geminiStartedAt = Date.now();
    const response = await fetchGeminiWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody)
      },
      requestTimeoutMs
    );
    const data = await response.json();
    geminiWaitMs = Date.now() - geminiStartedAt;

    // Giữ lại mã lỗi gốc của Gemini để endpoint dual có thể retry đúng
    // model bị quá tải mà không gọi lại model đã thành công.
    if (!response.ok || data.error) {
      const errorMessage = data?.error?.message ||
        `Gemini trả về HTTP ${response.status}.`;
      const upstreamStatus = response.status || 500;
      const retryableStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);
      const retryableMessage = /high demand|resource exhausted|unavailable|temporarily|overloaded|try again/i.test(errorMessage);
      const retryable = retryableStatuses.has(upstreamStatus) || retryableMessage;

      console.error("[KSK Gemini API Error]", {
        modelId,
        modelName,
        httpStatus: response.status,
        upstreamStatus,
        retryable,
        error: safeDiagnosticMessage(errorMessage),
        elapsedMs: geminiWaitMs
      });

      return NextResponse.json(
        { error: errorMessage, upstreamStatus, retryable },
        {
          status: retryable
            ? (upstreamStatus >= 400 ? upstreamStatus : 503)
            : (upstreamStatus >= 400 ? upstreamStatus : 500)
        }
      );
    }

    const parseStartedAt = Date.now();
    const textResult = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!textResult) {
      console.error("[KSK Gemini Empty Candidate]", {
        modelId,
        modelName,
        modelVersion: data?.modelVersion ?? null,
        candidateCount: Array.isArray(data?.candidates) ? data.candidates.length : 0,
        finishReason: data?.candidates?.[0]?.finishReason ?? null,
        promptBlockReason: data?.promptFeedback?.blockReason ?? null,
        elapsedMs: geminiWaitMs
      });
      throw new Error("AI không trả về kết quả hợp lệ.");
    }

    const cleanJsonText = textResult.replace(/```json/g, "").replace(/```/g, "").trim();
    const rawPatients = JSON.parse(cleanJsonText);

    if (!Array.isArray(rawPatients)) throw new Error("AI trả về dữ liệu không phải mảng hồ sơ.");
    const diagnosePatients = (patients: any[]) => {
  return patients.map((p: any) => ({
    segment_index: p?.segment_index ?? null,

    // Chỉ đếm số trường có dữ liệu, không in nội dung y tế
    nonEmptyFields: Object.entries(p || {}).filter(([key, value]) =>
      !["segment_index", "page_start", "page_end"].includes(key) &&
      value !== null &&
      value !== undefined &&
      String(value).trim() !== ""
    ).length,

    returnedKeys: Object.keys(p || {})
  }));
};

console.log(
  "[KSK Diagnostic] Gemini raw response",
  JSON.stringify(
    {
      modelId,
      expectedSegments: patientRanges?.map(
        (r: any) => r.segment_index
      ),
      rawPatientCount: rawPatients.length,
      records: rawPatients.map((patient: any) => ({
        segment_index: patient.segment_index,
        nonEmptyFields: Object.entries(patient)
          .filter(([key, value]) => {
            if (
              key === "segment_index" ||
              key === "page_start" ||
              key === "page_end"
            ) {
              return false;
            }

            return (
              value !== null &&
              value !== undefined &&
              String(value).trim() !== ""
            );
          })
          .map(([key]) => key),
      })),
    },
    null,
    2
  )
);
    // Kiểm tra và giới hạn khoảng trang theo đúng kích thước lô.
    const validatedPatients = rawPatients.flatMap((patient: any) => {
      if (Array.isArray(patientRanges)) {
        const segmentIndex = Number(patient?.segment_index);
        const trustedRange = patientRanges.find((range: any) => Number(range.segment_index) === segmentIndex);
        if (!trustedRange) return [];
        return [{
          ...patient,
          segment_index: segmentIndex,
          page_start: Number(trustedRange.page_start),
          page_end: Number(trustedRange.page_end)
        }];
      }
      const start = Number(patient?.page_start);
      const end = Number(patient?.page_end);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= pages.length) return [];
      return [{ ...patient, page_start: start, page_end: Math.min(end, pages.length - 1) }];
    });

    console.log("[KSK Diagnostic] After validation", {
  modelId,
  rawCount: rawPatients.length,
  validatedCount: validatedPatients.length,
  validatedSegments: validatedPatients.map(
    (p: any) => p.segment_index
  )
});
    let cleanedPatients = validatedPatients;
    parseResultMs = Date.now() - parseStartedAt;

    // 4. CHUẨN HÓA DỮ LIỆU CHO ADULT_18
    const normalizationStartedAt = Date.now();
    if (docType === "STUDENT") {
      const studentFields = [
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
      cleanedPatients = validatedPatients.map((patient: any) => {
        const normalized: any = {
          segment_index: patient.segment_index,
          page_start: patient.page_start,
          page_end: patient.page_end
        };
        for (const key of studentFields) {
          normalized[key] = String(patient?.[key] ?? "").trim();
        }
        return normalized;
      });
    }

    if (docType === "ADULT_18") {
      const normalizeForRules = (value: any) => String(value ?? "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/đ/g, "d")
        .replace(/Đ/g, "D")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();

      // Chỉ coi là bình thường khi nội dung sau khi bỏ cụm dấu mộc bình thường
      // không còn kết luận cụ thể nào khác. Ví dụ “...; mất răng 36” KHÔNG bình thường.
      const isClearlyNormal = (value: any) => {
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
        // Bỏ một số từ nối vô nghĩa còn lại sau khi loại dấu mộc.
        text = text.replace(/\b(hien tai|tai thoi diem kham|ket luan|dau moc|va|hoac|khong co gi khac)\b/g, " ")
          .replace(/\s+/g, " ").trim();
        return text.length === 0;
      };

      const isNegativeOnly = (value: any) => {
        const text = normalizeForRules(value);
        if (!text || text.includes("khong binh thuong")) return false;
        return /^(khong|chua|khong co|khong thay|khong ghi nhan|khong phat hien)(\s|$)/.test(text);
      };

      const normalizeClassification = (value: any) => {
        const raw = String(value ?? "").trim().toUpperCase().replace(/\s+/g, "");
        // Giữ cả các ký hiệu vạch mà OCR đôi khi đọc thay cho số La Mã.
        if (["1", "I", "|"].includes(raw)) return "1";
        if (["2", "II", "11", "||"].includes(raw)) return "2";
        if (["3", "III", "111", "|||"].includes(raw)) return "3";
        if (["4", "IV", "1V", "14"].includes(raw)) return "4";
        if (["5", "V", "15"].includes(raw)) return "5";
        return String(value ?? "").trim();
      };

      const historyNoDefaults = [
        "TSGD_MAC_BENH",
        "TSBT_BENH_TRONG_5_NAM_QUA",
        "TSBT_BENH_THAN_KINH",
        "TSBT_BENH_MAT",
        "TSBT_BENH_TAI",
        "TSBT_BENH_TIM",
        "TSBT_PHAU_THUAT_TIM",
        "TSBT_TANG_HUYET_AP",
        "TSBT_KHO_THO",
        "TSBT_BENH_PHOI",
        "TSBT_BENH_THAN",
        "TSBT_NGHIEN_RUOU",
        "TSBT_DAI_THAO_DUONG",
        "TSBT_BENH_TAM_THAN",
        "TSBT_MAT_Y_THUC",
        "TSBT_NGAT",
        "TSBT_BENH_TIEU_HOA",
        "TSBT_ROI_LOAN_GIAC_NGU",
        "TSBT_TAI_BIEN",
        "TSBT_BENH_COT_SONG",
        "TSBT_RUOU_THUONG_XUYEN",
        "TSBT_MA_TUY",
        "TSBT_BENH_KHAC",
        "TSBT_DANG_DIEU_TRI_BENH",
        "TSBT_THAI_SAN"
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
        "NOI_KHOA_THAN_KINH", "NOI_KHOA_TAM_THAN",
        "KET_QUA_KHAM_NGOAI_KHOA", "KET_QUA_KHAM_DA_LIEU"
      ]);

      cleanedPatients = validatedPatients.map((patient: any) => {
        const p = { ...patient };

        // Hồ sơ Nam không có phần sản phụ khoa. Chỉ áp dụng khi AI xác định
        // rõ giới tính là Nam; giới tính rỗng/không rõ không bị suy đoán.
        if (docType === "ADULT_18" && isExplicitlyMaleGender(p.GIOI_TINH)) {
          for (const key of MALE_ONLY_SUPPRESS_FIELDS) p[key] = "";
        }

        const cccdIssuePlace = String(p["NOICAP_CCCD"] ?? "").trim();
        if (cccdIssuePlace) {
          const normalizedIssuePlace = cccdIssuePlace
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/đ/gi, "d")
            .toLocaleLowerCase("vi-VN")
            .replace(/[^a-z0-9]+/g, " ")
            .trim();
          p["NOICAP_CCCD"] = /\bbo cong an\b/.test(normalizedIssuePlace)
            ? "Bộ Công An"
            : "Cục trưởng Cục CS QLHC về TTXH";
        }

        // Bốn trường thính lực là giá trị mặc định cố định theo yêu cầu của biểu mẫu.
        // Ghi đè cả khi Gemini đọc nhầm thành 15/10 hoặc một giá trị khác.
        p["TAI_PHAI_NOI_THUONG"] = "5";
        p["TAI_TRAI_NOI_THUONG"] = "5";
        p["TAI_PHAI_NOI_THAM"] = "0.5";
        p["TAI_TRAI_NOI_THAM"] = "0.5";

        // Chuẩn hóa mã răng FDI trong các trường Răng-Hàm-Mặt.
        // Ví dụ “Mắt R36, R46” do OCR nhầm dấu thành “Mất răng 36, răng 46”.
        const extractToothCodes = (value: any): string[] => {
          const text = String(value ?? "");
          const codeMatches = Array.from(text.matchAll(/\bR\s*([1-4][1-8])\b/gi), match => match[1]);
          const spelledMatches = Array.from(text.matchAll(/\brăng\s*([1-4][1-8])\b/gi), match => match[1]);
          return Array.from(new Set([...codeMatches, ...spelledMatches]));
        };
        const canonicalizeDentalText = (value: any) => {
          const text = String(value ?? "").trim();
          return text
            .replace(/\brăng\s*R\s*([1-4][1-8])\b/gi, "răng $1")
            .replace(/\bR\s*([1-4][1-8])\b/gi, "răng $1")
            .replace(/\brăng\s+răng\s+/gi, "răng ")
            .replace(/,[\t ]*/g, ", ");
        };
        ["HAM_TREN", "HAM_DUOI", "BENH_KHAC_RANG_HAM_MAT"].forEach(key => {
          p[key] = canonicalizeDentalText(p[key]);
        });

        // Chuẩn hóa các cách ghi sản khoa phổ biến, giữ nguyên các mã PARA (0000, 1001...).
        const normalizeObstetricText = (value: unknown) => {
          let text = String(value ?? "");
          // Thay cả cụm sinh thường/đẻ thường, không chỉ thay riêng ký hiệu ST.
          const vaginalPattern = /(?:\bST\b|\bsinh\s+thường|\bđẻ\s+thường)(?:\s*(?:lần\s*)?(\d{1,2}))?(?:\s*lần)?/gi;
          text = text.replace(vaginalPattern, (_match, count) =>
            `Sinh thường${count ? ` ${count} lần` : ""}`);

          // Bắt trọn mọi cách ghi sinh mổ và số/năm đi kèm, ví dụ "Mổ đẻ 1",
          // "SM 2018", "sinh mổ 2 lần"; không để sót chữ "đẻ" hay con số ở cuối.
          const cesareanPattern = /(?:\bSM\b|\bsinh\s+mổ|\bmổ\s*(?:lấy\s*thai|đẻ)?|\bđẻ\s*mổ)(?:\s*(?:(?:lần|năm)\s*)?(\d{1,4}))?(?:\s*lần)?/gi;
          const cesareanMatches = Array.from(text.matchAll(cesareanPattern));
          if (cesareanMatches.length) {
            const explicitCounts = cesareanMatches
              .map(match => match[1] ? Number(match[1]) : null)
              .filter((count): count is number => count !== null && count > 0 && count < 100);
            const years = cesareanMatches
              .map(match => match[1] ? Number(match[1]) : null)
              .filter((year): year is number => year !== null && year >= 1900 && year <= 2100);
            const count = years.length ? new Set(years).size : explicitCounts.length ? Math.max(...explicitCounts) : cesareanMatches.length;
            text = text.replace(cesareanPattern, " ").replace(/\s*[,;]\s*/g, "; ").replace(/^[\s;,]+|[\s;,]+$/g, "");
            text = [text, `Mổ lấy thai ${count} lần`].filter(Boolean).join("; ");
          }
          return text.replace(/\s*[,;]\s*/g, "; ").trim();
        };
        ["TSBT_THAI_SAN", "KET_QUA_KHAM_SAN_PHU_KHOA"].forEach(key => {
          p[key] = normalizeObstetricText(p[key]);
        });

        // Nếu Gemini đưa mã răng Rxx nhầm sang trường Mắt, chuyển nội dung răng
        // về Răng-Hàm-Mặt và không để lại chẩn đoán răng trong chuyên khoa Mắt.
        const eyeFinding = String(p["BENH_KHAC_MAT"] ?? "").trim();
        const eyeToothCodes = extractToothCodes(eyeFinding);
        if (eyeToothCodes.length) {
          const eyeChunks = eyeFinding.split(/[;\n]+/).map((part: string) => part.trim()).filter(Boolean);
          const dentalChunks = eyeChunks
            .filter((part: string) => extractToothCodes(part).length > 0)
            .map((part: string) => canonicalizeDentalText(part)
              .replace(/^mắt(?=\s+răng\b)/i, "Mất"));
          p["BENH_KHAC_MAT"] = eyeChunks
            .filter((part: string) => extractToothCodes(part).length === 0)
            .join("; ");
          const dentalText = String(p["BENH_KHAC_RANG_HAM_MAT"] ?? "").trim();
          p["BENH_KHAC_RANG_HAM_MAT"] = canonicalizeDentalText(
            [dentalText, ...dentalChunks].filter(Boolean).join("; ")
          );
        }

        // Giữ các mặc định "Không" của mẫu cho câu hỏi tiền sử Có/Không.
        historyNoDefaults.forEach(key => {
          if (p[key] === undefined || p[key] === null || String(p[key]).trim() === "") p[key] = "Không";
        });

        clinicalPairs.forEach(([descKey, plKey]) => {
          const description = p[descKey];
          const descriptionText = normalizeForRules(description);
          const existingClass = normalizeClassification(p[plKey]);

          if (!descriptionText && blankDefaultsToNormal.has(descKey)) {
            p[descKey] = "Bình thường";
            p[plKey] = "1";
            return;
          }

          // Chỉ tự gán loại 1 khi thực sự đọc thấy dấu/kết luận bình thường.
          // Trường trống không đồng nghĩa bình thường; kết luận bất thường phải
          // giữ phân loại bác sĩ đã đánh dấu, nếu chưa đọc được thì để trống.
          if (isClearlyNormal(description)) {
            p[plKey] = "1";
          } else if (existingClass) {
            p[plKey] = existingClass;
          } else if (descriptionText) {
            p[plKey] = "";
          }
        });

        // Phân loại Răng-Hàm-Mặt phải xét đồng thời hàm trên, hàm dưới và bệnh khác.
        // Không được tự gán loại 1 nếu một trong các vị trí có phát hiện như mất răng.
        const dentalDescriptions = ["HAM_TREN", "HAM_DUOI", "BENH_KHAC_RANG_HAM_MAT"]
          .map(key => String(p[key] ?? "").trim()).filter(Boolean);
        const dentalHasAbnormalFinding = dentalDescriptions.some(value =>
          !isClearlyNormal(value) && !isNegativeOnly(value)
        );
        const dentalClass = normalizeClassification(p["KHAM_RANG_HAM_MAT_PL"]);
        if (dentalHasAbnormalFinding) {
          // Chỉ giữ phân loại bác sĩ/model đã đọc; không tự suy đoán cấp độ bệnh.
          p["KHAM_RANG_HAM_MAT_PL"] = dentalClass;
        } else if (dentalDescriptions.some(isClearlyNormal)) {
          p["KHAM_RANG_HAM_MAT_PL"] = "1";
        } else if (dentalClass) {
          p["KHAM_RANG_HAM_MAT_PL"] = dentalClass;
        }

        if (!p["KHAM_THE_LUC_PL"] || String(p["KHAM_THE_LUC_PL"]).trim() === "") {
          p["KHAM_THE_LUC_PL"] = "1";
        } else {
          p["KHAM_THE_LUC_PL"] = normalizeClassification(p["KHAM_THE_LUC_PL"]);
        }

        // Phân loại sức khỏe chung: chỉ tự đặt 1 khi kết luận chung là bình thường
        // và không có phát hiện cụ thể ở bất kỳ chuyên khoa nào.
        const abnormalFindingKeys = [
          "NOI_KHOA_TUAN_HOAN", "NOI_KHOA_HO_HAP", "NOI_KHOA_TIEU_HOA",
          "NOI_KHOA_THAN_TN_SD", "NOI_KHOA_NOI_TIET", "NOI_KHOA_CO_XUONG_KHOP",
          "NOI_KHOA_THAN_KINH", "NOI_KHOA_TAM_THAN", "KET_QUA_KHAM_NGOAI_KHOA",
          "KET_QUA_KHAM_DA_LIEU", "BENH_KHAC_MAT", "BENH_KHAC_TAI_MUI_HONG",
          "HAM_TREN", "HAM_DUOI", "BENH_KHAC_RANG_HAM_MAT", "KET_QUA_KHAM_SAN_PHU_KHOA",
          "CAC_BENH_TAT_NEU_CO"
        ];
        // Giữ nguyên KET_LUAN_BENH do model đọc trực tiếp từ phiếu; không tự ghép
        // hoặc loại phát hiện ở backend để tránh lặp và tránh làm mất ý nghĩa ghi tay.
        const hasSpecificFinding = abnormalFindingKeys.some(key => {
          const value = String(p[key] ?? "").trim();
          return !!value && !isClearlyNormal(value) && !isNegativeOnly(value);
        });
        const overallConclusionIsNormal = isClearlyNormal(p["KET_LUAN_BENH"]);
        if (overallConclusionIsNormal && !hasSpecificFinding) {
          p["PHAN_LOAI_SK"] = "1";
        } else if (p["PHAN_LOAI_SK"] && String(p["PHAN_LOAI_SK"]).trim() !== "") {
          p["PHAN_LOAI_SK"] = normalizeClassification(p["PHAN_LOAI_SK"]);
        } else {
          // Không đoán phân loại chung khi có phát hiện hoặc thiếu kết luận rõ ràng.
          p["PHAN_LOAI_SK"] = "";
        }

        return p;
      });
    }

    // Không coi phản hồi rỗng/thiếu segment là thành công. Các bản ghi không có
    // segment_index hợp lệ đã bị loại ở bước validation; nếu vẫn trả HTTP 200,
    // extract-dual sẽ giữ model rỗng và giao diện dựng các trường trống.
    if (Array.isArray(patientRanges)) {
      const expectedSegments = patientRanges
        .map((range: any) => Number(range.segment_index))
        .filter((segment: number) => Number.isInteger(segment));
      const returnedSegments = cleanedPatients
        .map((patient: any) => Number(patient.segment_index))
        .filter((segment: number) => Number.isInteger(segment));
      const returnedSegmentSet = new Set(returnedSegments);
      const missingSegments = expectedSegments.filter(segment => !returnedSegmentSet.has(segment));

      if (cleanedPatients.length === 0 || missingSegments.length > 0) {
        console.warn("[KSK Diagnostic] Incomplete model response", {
          modelId,
          expectedSegments,
          returnedSegments,
          missingSegments
        });
        return NextResponse.json(
          {
            error: "Model không trả đủ hồ sơ theo các segment đã yêu cầu.",
            retryable: true,
            upstreamStatus: 502,
            expectedSegments,
            returnedSegments,
            missingSegments
          },
          { status: 502 }
        );
      }
    }

    normalizationMs = Date.now() - normalizationStartedAt;
    const fieldNonEmptyCounts: Record<string, number> = {};
    for (const patient of cleanedPatients) {
      for (const [key, value] of Object.entries(patient)) {
        if (["segment_index", "page_start", "page_end"].includes(key)) continue;
        if (value !== null && value !== undefined && String(value).trim() !== "") {
          fieldNonEmptyCounts[key] = (fieldNonEmptyCounts[key] || 0) + 1;
        }
      }
    }
    const nonEmptyValueCount = Object.values(fieldNonEmptyCounts).reduce((sum, count) => sum + count, 0);
    const performanceMetrics = {
      modelId,
      primaryModelName,
      modelName,
      modelFallbackUsed,
      modelVersion: data?.modelVersion ?? null,
      pages: requestPageCount,
      patientsReturned: cleanedPatients.length,
      finishReason: data?.candidates?.[0]?.finishReason ?? null,
      promptBlockReason: data?.promptFeedback?.blockReason ?? null,
      nonEmptyValueCount,
      ...(process.env.NODE_ENV !== "production" ? {
        rawPatients: Array.isArray(rawPatients) ? rawPatients.length : 0,
        candidateCount: Array.isArray(data?.candidates) ? data.candidates.length : 0,
        responseTextChars: textResult.length,
        fieldNonEmptyCounts,
        requestPrepMs,
        geminiWaitMs,
        parseResultMs,
        normalizationMs,
        totalServerMs: Date.now() - routeStartedAt
      } : {})
    };
    console.info("[KSK Performance] Extract API", performanceMetrics);
    return NextResponse.json({ patients: cleanedPatients, performance: performanceMetrics });
  } catch (error: any) {
    const isTimeout = error?.name === "AbortError";
    const errorMessage = safeDiagnosticMessage(error?.message || "Lỗi không xác định khi gọi Gemini.");
    console.error("[KSK Extract Route Failure]", {
      modelId: diagnosticModelId,
      modelName: diagnosticModelName,
      errorName: error?.name || "Error",
      error: errorMessage,
      timeout: isTimeout,
      elapsedMs: Date.now() - routeStartedAt
    });
    return NextResponse.json(
      {
        error: isTimeout
          ? "Gemini không trả kết quả trong thời gian cho phép."
          : errorMessage,
        retryable: isTimeout,
        upstreamStatus: isTimeout ? 504 : 500
      },
      { status: isTimeout ? 504 : 500 }
    );
  }
}
