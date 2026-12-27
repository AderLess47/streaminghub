import { androidRelease } from "@/lib/android-release";
import { proxyApkResponse } from "@/lib/apk-proxy";

export const dynamic = "force-dynamic";

/**
 * Short, stable same-origin URL for the Fire TV Downloader app.
 * Serving the bytes directly avoids relying on a cross-origin redirect.
 */
export async function GET() {
  return proxyApkResponse({
    upstreamUrl: androidRelease.path,
    fileName: androidRelease.fileName,
  });
}
