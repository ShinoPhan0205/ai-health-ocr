import { NextResponse } from "next/server";

// Cấu hình tăng Timeout cho Next.js / Vercel (cho phép chạy tối đa 60 giây)
export const maxDuration = 60;

export async function POST(req: Request) {
  const routeStartedAt = Date.now();
  let requestPrepMs = 0;
  let geminiWaitMs = 0;
  let parseResultMs = 0;
  let normalizationMs = 0;
  let requestPageCount = 0;
  try {
    const requestParseStartedAt = Date.now();
    // 1. NHẬN THÊM docType TỪ FRONTEND
    const { pages, modelId, docType = "ADULT_18", patientRanges } = await req.json();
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
      return NextResponse.json({ error: "Hồ sơ học sinh bắt buộc phải có patientRanges do OCR phân đoạn." }, { status: 400 });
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
          return NextResponse.json({ error: "Khoảng trang bệnh nhân do OCR cung cấp không hợp lệ." }, { status: 400 });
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
    const modelName = isModel2 ? "gemini-3.5-flash-lite" : "gemini-3.1-flash-lite";

    if (!apiKey) {
      return NextResponse.json(
        { error: `Chưa cấu hình ${isModel2 ? "GEMINI_API_KEY_2" : "GEMINI_API_KEY_1"} trong .env.local` },
        { status: 500 }
      );
    }

    const imageParts = pages.map((page: any) => ({
      inlineData: { mimeType: "image/jpeg", data: page.base64.split(",")[1] }
    }));
    requestPageCount = pages.length;
    requestPrepMs = Date.now() - requestParseStartedAt;

    // 2. CẤU HÌNH PROMPT VÀ JSON SCHEMA THEO TỪNG LOẠI HỒ SƠ
    let prompt = "";
    let responseSchema: any = null;

    if (docType === "STUDENT") {
      // Frontend gửi một lô có thể gồm nhiều học sinh, đã phân đoạn bằng STUDENT_START.
      // Các page_start/page_end/segment_index là ranh giới có thẩm quyền từ OCR.
      prompt = `Bạn là chuyên gia bóc tách hồ sơ khám sức khỏe học sinh từ ảnh scan.
PDF đã được frontend chia thành các hồ sơ riêng. Mỗi khoảng trang dưới đây tính theo chỉ số ảnh trong request, bắt đầu từ 0:
${JSON.stringify(patientRanges || [])}
NHIỆM VỤ: đọc đúng các trang của từng khoảng và trả về CHÍNH XÁC MỘT object cho MỖI segment_index, theo đúng thứ tự danh sách.

QUY TẮC BẮT BUỘC:
1. Không tự chia, tách, gộp, bỏ qua hoặc đổi thứ tự hồ sơ. Response phải là mảng có đúng số object bằng số patientRanges. Mỗi object phải có segment_index tương ứng.
2. Với mỗi segment_index, chỉ đọc đúng phiếu khám sức khỏe học sinh thuộc page_start đến page_end của segment đó. Không lấy thông tin từ segment khác.
3. Bỏ qua hoàn toàn các trang xét nghiệm/cận lâm sàng và không lấy kết quả xét nghiệm làm dữ liệu khám lâm sàng.
4. Đọc cả chữ in, chữ viết tay, dấu tick, dấu khoanh, dấu mộc và các ghi chú ở cuối trang. Không bỏ qua kết luận chỉ vì nằm ở trang cuối.
5. Trường KET_LUAN_CHUNG phải chép nội dung mục “KẾT LUẬN CHUNG” trên biểu mẫu. Không đổi tên trường này thành healthIssuesNote; website đích sẽ được Extension ánh xạ sau.
6. Thông tin không có hoặc không đọc được thì trả chuỗi rỗng; không tự suy luận hoặc điền mặc định.
7. Họ tên viết hoa nếu đọc rõ. Ngày tháng giữ định dạng DD/MM/YYYY khi có thể xác định chắc chắn.
8. Tiền sử bệnh: không cần chép chi tiết bệnh. Chỉ xác định có hay không có tiền sử bệnh tật từ phần tiền sử gia đình/bản thân. Nếu có bất kỳ tiền sử bệnh tật nào, đặt hasMedicalHistory=true; nếu không có hoặc không đánh dấu có, đặt false. Không tự chẩn đoán.
9. Nhóm máu chỉ điền khi nhìn thấy giá trị rõ ràng trên hồ sơ; nếu không có thì để chuỗi rỗng.
10. Không tự điền tên cơ sở giáo dục, cơ sở khám, ngày/giờ khám hoặc bác sĩ nếu không được ghi rõ trong hồ sơ. Các lựa chọn dùng chung và thông tin cấu hình theo PDF sẽ do Extension xử lý.
11. Với các trường chiều cao, cân nặng, BMI, mạch, huyết áp và khám chuyên khoa, giữ đúng giá trị/nội dung thực tế trên ảnh. Không tự tính hoặc tự chuẩn hóa thành chẩn đoán.
12. QUY TẮC GẠCH CHÉO + “BT” (BÌNH THƯỜNG) ÁP DỤNG CHO BIỂU MẪU HỌC SINH: Phải quan sát ảnh gốc và bố cục các dòng khám, không chỉ đọc chữ OCR riêng lẻ. Nếu bác sĩ kẻ một nét gạch chéo/đường liên tục xuyên qua một hoặc nhiều dòng khám và ghi “BT” để xác nhận các dòng đó bình thường, hãy áp dụng cho TẤT CẢ các trường khám nằm rõ ràng trong phạm vi nét đánh dấu. Với từng trường được xác nhận bình thường, ghi “Hiện tại chưa phát hiện bất thường”. Không được chỉ ghi BT ở một trường rồi để trống các trường khác thuộc cùng phạm vi. Tuy nhiên, phải giữ nguyên mọi bất thường cụ thể được ghi riêng; không ghi đè bất thường bằng BT. Không suy đoán phạm vi nếu nét gạch không rõ hoặc không thể xác định dòng nào được đánh dấu; khi đó để trống trường chưa chắc chắn. Quy tắc này áp dụng cho các mục khám mắt, tai-mũi-họng, răng-hàm-mặt và các mục khám khác của học sinh.
13. Bốn trường thính lực của học sinh cũng dùng mặc định của biểu mẫu: TAI_TRAI_NOI_THUONG=5, TAI_PHAI_NOI_THUONG=5, TAI_TRAI_NOI_THAM=0.5, TAI_PHAI_NOI_THAM=0.5. Không tự đọc hoặc suy đoán các giá trị này từ ảnh; hệ thống sẽ áp dụng sau trích xuất.
14. Trả về JSON đúng schema, không kèm giải thích.`;

      responseSchema = {
        type: "ARRAY",
        description: "Một hồ sơ học sinh đã được phân đoạn sẵn",
        items: {
          type: "OBJECT",
          properties: {
            segment_index: { type: "INTEGER", description: "Sao chép chính xác segment_index từ patientRanges" },
            fullName: { type: "STRING", description: "Họ và tên học sinh" },
            gender: { type: "STRING", description: "Giới tính: Nam hoặc Nữ nếu đọc được" },
            dateOfBirth: { type: "STRING", description: "Ngày sinh DD/MM/YYYY" },
            age: { type: "INTEGER", description: "Tuổi nếu có ghi rõ" },
            idNumber: { type: "STRING", description: "Số định danh cá nhân/CCCD" },
            idIssueDate: { type: "STRING", description: "Ngày cấp giấy tờ nếu có" },
            idIssuePlace: { type: "STRING", description: "Nơi cấp nếu có" },
            ethnicity: { type: "STRING", description: "Dân tộc nếu có ghi" },
            phone: { type: "STRING", description: "Số điện thoại nếu có" },
            province: { type: "STRING", description: "Tỉnh/thành phố nơi ở hiện tại nếu có" },
            ward: { type: "STRING", description: "Xã/phường nơi ở hiện tại nếu có" },
            addressDetail: { type: "STRING", description: "Số nhà/thôn/xóm/địa chỉ chi tiết" },
            schoolCode: { type: "STRING", description: "Mã cơ sở giáo dục nếu có trên hồ sơ" },
            bloodGroup: { type: "STRING", description: "Nhóm máu chỉ khi có giá trị rõ ràng" },
            height: { type: "STRING", description: "Chiều cao (cm) đúng theo phiếu" },
            weight: { type: "STRING", description: "Cân nặng (kg) đúng theo phiếu" },
            bmi: { type: "STRING", description: "Chỉ số BMI nếu có ghi" },
            pulse: { type: "STRING", description: "Mạch nếu có ghi" },
            bloodPressure: { type: "STRING", description: "Huyết áp nếu có ghi" },
            visionRightWithoutGlasses: { type: "STRING", description: "Thị lực mắt phải không kính nếu có" },
            visionLeftWithoutGlasses: { type: "STRING", description: "Thị lực mắt trái không kính nếu có" },
            visionRightWithGlasses: { type: "STRING", description: "Thị lực mắt phải có kính nếu có" },
            visionLeftWithGlasses: { type: "STRING", description: "Thị lực mắt trái có kính nếu có" },
            eyeOtherDiseases: { type: "STRING", description: "Bệnh khác/kết quả khám mắt" },
            TAI_TRAI_NOI_THUONG: { type: "STRING", description: "Thính lực tai trái - nói thường; hệ thống mặc định 5" },
            TAI_PHAI_NOI_THUONG: { type: "STRING", description: "Thính lực tai phải - nói thường; hệ thống mặc định 5" },
            TAI_TRAI_NOI_THAM: { type: "STRING", description: "Thính lực tai trái - nói thầm; hệ thống mặc định 0.5" },
            TAI_PHAI_NOI_THAM: { type: "STRING", description: "Thính lực tai phải - nói thầm; hệ thống mặc định 0.5" },
            entOtherDiseases: { type: "STRING", description: "Bệnh khác/kết quả khám tai mũi họng" },
            upperJawExamination: { type: "STRING", description: "Kết quả khám hàm trên" },
            lowerJawExamination: { type: "STRING", description: "Kết quả khám hàm dưới" },
            dentalOtherDiseases: { type: "STRING", description: "Bệnh khác về răng-hàm-mặt" },
            prolongedSadnessAnxietyInsomniaNote: { type: "STRING", description: "Ghi nhận biểu hiện buồn bã/lo âu kéo dài/mất ngủ nếu có" },
            abnormalBehaviorSelfHarmRiskNote: { type: "STRING", description: "Ghi nhận hành vi bất thường/nguy cơ tự hủy hoại nếu có" },
            KET_LUAN_CHUNG: { type: "STRING", description: "Chép nội dung mục KẾT LUẬN CHUNG của phiếu khám học sinh" },
            hasMedicalHistory: { type: "BOOLEAN", description: "Có bất kỳ tiền sử bệnh tật nào được đánh dấu/ghi nhận hay không" },
            referToFacilityDetail: { type: "STRING", description: "Nội dung chuyển cơ sở khám chữa bệnh nếu có" }
          },
          required: ["segment_index", "fullName"]
        }
      };
    } else {
      prompt = Array.isArray(patientRanges)
        ? `Bạn là chuyên gia trích xuất dữ liệu hồ sơ khám sức khỏe người lớn từ ảnh scan.
RANH GIỚI BỆNH NHÂN ĐÃ ĐƯỢC OCR VÀ THUẬT TOÁN XÁC ĐỊNH TRƯỚC. KHÔNG ĐƯỢC TỰ CHIA LẠI, GỘP, TÁCH, ĐỔI THỨ TỰ HOẶC SUY ĐOÁN RANH GIỚI.
Các khoảng trang dưới đây là CHÍNH XÁC và tính theo chỉ số ảnh trong request, bắt đầu từ 0:
${JSON.stringify(patientRanges)}
YÊU CẦU TRÍCH XUẤT VÀ ĐỌC KHÁM LÂM SÀNG:
1. Trả về đúng một object cho MỖI segment_index được cung cấp, theo đúng thứ tự danh sách.
2. segment_index phải được sao chép nguyên vẹn; page_start/page_end phải giữ đúng khoảng OCR cung cấp.
3. Chỉ đọc trang thuộc đúng segment. Không lấy dữ liệu của bệnh nhân khác.
4. Hai model hoạt động độc lập, tự đọc ảnh gốc; không giả định hoặc sao chép kết quả của model còn lại.
5. Đọc lần lượt TẤT CẢ các ảnh được cung cấp trong segment. Ranh giới segment đã được frontend xác định: với hồ sơ ở giữa file, segment kết thúc ngay trước PATIENT_START của bệnh nhân kế tiếp; với hồ sơ cuối file, frontend dùng dấu hiệu trang kết luận để kiểm tra tính đầy đủ. Các trang có tiêu đề phiếu kết quả xét nghiệm đã được frontend loại riêng; không tự chia lại hoặc kéo dài ranh giới. Không bỏ qua phần khám lâm sàng, dấu mộc, chữ viết tay, dấu tick, số phân loại hoặc kết luận ở bất kỳ trang nào được cung cấp.
6. Không để trống trường nếu trên ảnh có nội dung đọc được. Nếu thực sự không có nội dung hoặc không thể đọc sau khi đã xem kỹ thì mới trả chuỗi rỗng. Không tự bịa dữ liệu.
7. Không dùng họ tên làm căn cứ thay đổi ranh giới.
8. Đọc đầy đủ các câu hỏi tiền sử gia đình và tiền sử bản thân TSGD_* và TSBT_*. Với Có/Không, đọc dấu đánh dấu thực tế. Nếu biểu mẫu quy định mặc định là Không và không có dấu xác nhận Có thì dùng Không; nếu không xác định được dấu thì để trống.
9. ĐỌC DẤU MỘC VÀ KẾT LUẬN THEO TỪNG CHUYÊN KHOA: phân biệt câu đóng dấu/in sẵn “HIỆN TẠI CHƯA PHÁT HIỆN BẤT THƯỜNG” với phần bác sĩ ghi thêm bằng tay hoặc đánh dấu khác. Nếu chỉ có dấu bình thường và không có kết luận bất thường bổ sung, ghi kết quả là “Hiện tại chưa phát hiện bất thường” và phân loại 1. Nếu có bất kỳ kết luận cụ thể nào khác dấu mộc (ví dụ tật khúc xạ, mất răng, tổn thương hoặc bệnh lý), phải ghi nhận kết luận đó; không được bỏ qua để giữ câu dấu mộc, cũng không tự động gán phân loại 1.
10. Với từng chuyên khoa, đọc số phân loại đúng ở ô/cột phân loại tương ứng của chính chuyên khoa đó (mã 1–5). Không lấy phân loại của chuyên khoa khác hoặc một số 1 đóng sẵn ở vị trí khác. Nếu có kết luận bất thường nhưng không đọc chắc được số phân loại thì để trống phân loại, không đoán.
11. PHÂN LOẠI SỨC KHỎE CHUNG: đọc dấu/kết luận chung và số phân loại chung trên biểu mẫu. Chỉ đặt phân loại 1 khi kết luận chung thực sự chỉ là bình thường/chưa phát hiện bất thường và không có phát hiện cụ thể bổ sung. Nếu có phát hiện cụ thể thì phải đọc phân loại chung thực tế; không tự gán 1.
12. GIẢI NGHĨA CHỮ VIẾT TẮT THEO NGỮ CẢNH Y KHOA VÀ CHUYÊN KHOA. Không chép máy móc chữ viết tắt nếu ý nghĩa rõ ràng. Ví dụ trong mục Răng-Hàm-Mặt, “Mất R36, R46” phải chuẩn hóa thành “Mất răng 36, răng 46”; R36/R46 là ký hiệu răng theo sơ đồ nha khoa, tuyệt đối không phải bệnh về mắt. Không đưa mã răng Rxx hoặc nội dung mất răng vào BENH_KHAC_MAT/KHAM_MAT_PL. Các nội dung về mắt như tật khúc xạ phải nằm ở BENH_KHAC_MAT; nội dung răng-hàm-mặt phải nằm ở HAM_TREN, HAM_DUOI hoặc BENH_KHAC_RANG_HAM_MAT tùy vị trí ghi trên biểu mẫu.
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

- Phải đối chiếu vị trí thực tế của nét bút với từng dòng và từng chuyên khoa. Không được bỏ sót các dòng nằm trong phạm vi đánh dấu chỉ vì chúng không có chữ viết tay riêng.

- ƯU TIÊN PHÁT HIỆN BẤT THƯỜNG CỤ THỂ: Nếu một dòng có nội dung bất thường riêng do bác sĩ ghi, ví dụ "hen suyễn" ở mục Hô hấp, phải giữ nguyên nội dung bất thường và phân loại thực tế của dòng đó. Không được ghi đè thành bình thường chỉ vì có nét gạch chéo đi qua khu vực này.

- Không mặc định mọi nét gạch chéo đều mang ý nghĩa bình thường. Chỉ áp dụng khi có đủ bằng chứng về hình dạng nét bút, phạm vi đánh dấu và dấu hiệu xác nhận BT.

- Nếu không xác định chắc chắn nét gạch áp dụng cho dòng nào, không tự suy diễn. Để trống thông tin chưa xác định để người dùng kiểm tra.
Chỉ trả về JSON theo schema, không kèm giải thích.`
        : `Bạn là chuyên gia đọc hồ sơ khám sức khỏe người lớn từ ảnh scan.
NHIỆM VỤ: đọc các ảnh trong lô và nhóm các trang thuộc cùng một bệnh nhân, sau đó trích xuất thông tin.
QUY TẮC: page_start/page_end là chỉ số ảnh trong lô từ 0; không dùng số trang in trên biểu mẫu; không gộp chỉ vì trùng họ tên; không bịa dữ liệu; trả về JSON đúng schema.`;

      // Thêm responseSchema cho ADULT_18 để Gemini ép khung JSON chuẩn 100%, chống lỗi gãy mảng hoặc mất dữ liệu ở người cuối
      responseSchema = {
        type: "ARRAY",
        description: "Danh sách hồ sơ khám sức khỏe người lớn",
        items: {
          type: "OBJECT",
          properties: {
            segment_index: { type: "INTEGER", description: "Mã segment OCR cung cấp; phải giữ nguyên" },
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
            HAM_TREN: { type: "STRING", description: "Kết quả khám hàm trên thuộc chuyên khoa Răng-Hàm-Mặt." },
            HAM_DUOI: { type: "STRING", description: "Kết quả khám hàm dưới thuộc chuyên khoa Răng-Hàm-Mặt." },
            BENH_KHAC_RANG_HAM_MAT: { type: "STRING", description: "Bệnh/kết luận khác thuộc Răng-Hàm-Mặt. Mã R36, R46 là mã răng, phải ghi thành Mất răng 36, răng 46; tuyệt đối không chuyển sang Mắt." },
            KHAM_RANG_HAM_MAT_PL: { type: "STRING", description: "Phân loại khám Răng-Hàm-Mặt 1-5, đọc đúng ô phân loại của chuyên khoa này." },
            PHAN_LOAI_SK: { type: "STRING", description: "Phân loại sức khỏe chung 1-5 theo kết luận và dấu/ô bác sĩ đánh dấu; không mặc định 1 nếu có phát hiện cụ thể." },
            KET_LUAN_BENH: { type: "STRING", description: "Kết luận chung; đọc cả dấu mộc bình thường và mọi kết luận cụ thể/viết tay bổ sung. Không bỏ mất phát hiện bất thường nằm cạnh dấu mộc." },
            CAC_BENH_TAT_NEU_CO: { type: "STRING", description: "Các bệnh/tật được ghi cụ thể; chuẩn hóa viết tắt theo đúng ngữ cảnh, giữ nguyên ý nghĩa y khoa." },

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

    const geminiStartedAt = Date.now();
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody)
      }
    );

    const data = await response.json();
    geminiWaitMs = Date.now() - geminiStartedAt;
    if (data.error) throw new Error(data.error.message);

    const parseStartedAt = Date.now();
    const textResult = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!textResult) throw new Error("AI không trả về kết quả hợp lệ.");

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
    const validatedPatients = (() => {
      if (docType === "STUDENT") {
        if (!Array.isArray(patientRanges)) return [];
        const bySegment = new Map<number, any>();
        for (const patient of rawPatients) {
          const segmentIndex = Number(patient?.segment_index);
          const trustedRange = patientRanges.find((range: any) => Number(range.segment_index) === segmentIndex);
          if (!trustedRange || bySegment.has(segmentIndex)) continue;
          bySegment.set(segmentIndex, {
            ...patient,
            segment_index: segmentIndex,
            page_start: Number(trustedRange.page_start),
            page_end: Number(trustedRange.page_end)
          });
        }
        if (bySegment.size !== patientRanges.length) {
          console.warn("[KSK Student] Gemini trả thiếu hồ sơ trong batch.", {
            modelId,
            expected: patientRanges.map((r: any) => r.segment_index),
            returned: Array.from(bySegment.keys())
          });
        }
        return patientRanges.flatMap((range: any) => {
          const record = bySegment.get(Number(range.segment_index));
          return record ? [record] : [];
        });
      }

      return rawPatients.flatMap((patient: any) => {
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
    })();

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

      cleanedPatients = validatedPatients.map((patient: any) => {
        const p = { ...patient };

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
        const formatMissingTeeth = (codes: string[]) =>
          codes.length ? `Mất răng ${codes.join(", răng ")}` : "";
        const canonicalizeDentalText = (value: any) => {
          const text = String(value ?? "").trim();
          const codes = extractToothCodes(text);
          if (!codes.length) return text;
          return formatMissingTeeth(codes);
        };
        ["HAM_TREN", "HAM_DUOI", "BENH_KHAC_RANG_HAM_MAT"].forEach(key => {
          p[key] = canonicalizeDentalText(p[key]);
        });

        // Nếu Gemini đưa mã răng Rxx nhầm sang trường Mắt, chuyển nội dung răng
        // về Răng-Hàm-Mặt và không để lại chẩn đoán răng trong chuyên khoa Mắt.
        const eyeFinding = String(p["BENH_KHAC_MAT"] ?? "").trim();
        const eyeToothCodes = extractToothCodes(eyeFinding);
        if (eyeToothCodes.length) {
          const withoutDentalPart = eyeFinding
            .replace(/(?:mắt|mất)?\s*R\s*[1-4][1-8](?:\s*(?:(?:,|;|và|&|\/)\s*)?R\s*[1-4][1-8])*/gi, " ")
            .replace(/(?:mất\s*)?răng\s*[1-4][1-8](?:\s*(?:(?:,|;|và|&|\/)\s*)?(?:răng\s*)?[1-4][1-8])*/gi, " ")
            .replace(/\s+/g, " ").replace(/^[,;\s]+|[,;\s]+$/g, "").trim();
          p["BENH_KHAC_MAT"] = withoutDentalPart;
          const dentalText = String(p["BENH_KHAC_RANG_HAM_MAT"] ?? "").trim();
          const existingCodes = extractToothCodes(dentalText);
          const mergedCodes = Array.from(new Set([...existingCodes, ...eyeToothCodes]));
          p["BENH_KHAC_RANG_HAM_MAT"] = formatMissingTeeth(mergedCodes) || canonicalizeDentalText(dentalText);
        }

        // Giữ các mặc định "Không" của mẫu cho câu hỏi tiền sử Có/Không.
        historyNoDefaults.forEach(key => {
          if (p[key] === undefined || p[key] === null || String(p[key]).trim() === "") p[key] = "Không";
        });

        clinicalPairs.forEach(([descKey, plKey]) => {
          const description = p[descKey];
          const descriptionText = normalizeForRules(description);
          const existingClass = normalizeClassification(p[plKey]);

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
    } else if (docType === "STUDENT") {
      // Không đưa mặc định người lớn sang học sinh. Chỉ tạo ghi chú tiền sử
      // đúng nguyên văn theo yêu cầu; không lưu chi tiết bệnh sử.
      cleanedPatients = validatedPatients.map((patient: any) => {
        const p = { ...patient };
        const historyFlag = p.hasMedicalHistory === true ||
          String(p.hasMedicalHistory ?? "").trim().toLowerCase() === "true" ||
          String(p.hasMedicalHistory ?? "").trim().toLowerCase() === "yes" ||
          String(p.hasMedicalHistory ?? "").trim().toLowerCase() === "có";
        p.MEDICAL_HISTORY_NOTE = historyFlag ? "Có tiền sử bệnh tật" : "";
        delete p.hasMedicalHistory;

        // Bốn trường thính lực học sinh dùng cùng giá trị mặc định đã thống nhất ở người lớn.
        // Áp dụng sau Gemini để tránh model đọc nhầm số/đơn vị trên ảnh.
        p.TAI_TRAI_NOI_THUONG = "5";
        p.TAI_PHAI_NOI_THUONG = "5";
        p.TAI_TRAI_NOI_THAM = "0.5";
        p.TAI_PHAI_NOI_THAM = "0.5";

        // Các trường cấu hình do Extension cung cấp không được AI tự điền.
        // Giữ cột schoolCode để nhận giá trị nếu mã thực sự xuất hiện trên PDF.
        p.schoolName = "";
        return p;
      });
    }

    normalizationMs = Date.now() - normalizationStartedAt;
    const performanceMetrics = {
      modelId,
      pages: requestPageCount,
      patientsReturned: cleanedPatients.length,
      requestPrepMs,
      geminiWaitMs,
      parseResultMs,
      normalizationMs,
      totalServerMs: Date.now() - routeStartedAt
    };
    console.info("[KSK Performance] Extract API", performanceMetrics);
    return NextResponse.json({ patients: cleanedPatients, performance: performanceMetrics });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}