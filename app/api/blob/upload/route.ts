import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { NextResponse } from "next/server";


export async function POST(request: Request): Promise<NextResponse> {
  // Không yêu cầu mật khẩu ứng dụng; chỉ cấp token cho PDF trong ksk-temp/.
  const body = (await request.json()) as HandleUploadBody;
  try {
    const jsonResponse = await handleUpload({
      body,
      request,
      onBeforeGenerateToken: async (pathname) => {
        if (!pathname.startsWith("ksk-temp/") || !pathname.toLowerCase().endsWith(".pdf")) {
          throw new Error("Chỉ cho phép upload PDF tạm trong thư mục ksk-temp.");
        }
        return {
          allowedContentTypes: ["application/pdf"],
          maximumSizeInBytes: 50 * 1024 * 1024,
          addRandomSuffix: true,
          cacheControlMaxAge: 60,
          tokenPayload: JSON.stringify({ purpose: "temporary-key3-classification" })
        };
      },
      onUploadCompleted: async ({ blob }) => {
        // Không lưu hồ sơ y tế vào database; file sẽ được xóa sau khi KEY 3 xử lý.
        console.info("[KSK Blob] Temporary PDF uploaded", {
          pathname: blob.pathname,
          contentType: blob.contentType,
        });
      }
    });
    return NextResponse.json(jsonResponse);
  } catch (error: any) {
    return NextResponse.json(
      { error: error?.message || "Không thể cấp quyền upload Vercel Blob." },
      { status: 400 }
    );
  }
}
