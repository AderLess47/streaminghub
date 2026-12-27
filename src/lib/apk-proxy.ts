/**
 * Gezählter Proxy für den APK-Download.
 *
 * Die Antwort wird bytegenau begrenzt und mit Zeitbudget für träge Quellen
 * ausgeliefert. Eine announced Content-Length wird nur übernommen, wenn sie
 * gültig und innerhalb der Grenze liegt; weicht der tatsächliche Stream ab,
 * bricht die Übertragung ab, statt eine falsche Datei auszuliefern. Ohne Länge
 * wird chunked übertragen und trotzdem gezählt.
 */

/** Obergrenzen und Zeitbudget für den Download-Pfad. */
export const APK_UPSTREAM_HEADERS_TIMEOUT_MS = 15_000;
export const APK_STREAM_IDLE_TIMEOUT_MS = 15_000;
export const APK_STREAM_TOTAL_TIMEOUT_MS = 120_000;
export const APK_MAX_BYTES = 250 * 1024 * 1024;

export type ApkProxyOptions = {
  upstreamUrl: string;
  fileName: string;
  maxBytes?: number;
  headersTimeoutMs?: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  /** Für Tests austauschbar; Standard ist das globale fetch. */
  fetchImpl?: typeof fetch;
};

export function apkUnavailable() {
  return new Response("APK is currently unavailable.", {
    status: 502,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export async function proxyApkResponse(options: ApkProxyOptions): Promise<Response> {
  const maxBytes = options.maxBytes ?? APK_MAX_BYTES;
  const headersTimeoutMs = options.headersTimeoutMs ?? APK_UPSTREAM_HEADERS_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? APK_STREAM_IDLE_TIMEOUT_MS;
  const totalTimeoutMs = options.totalTimeoutMs ?? APK_STREAM_TOTAL_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;

  const upstreamController = new AbortController();
  const headerTimer = setTimeout(() => upstreamController.abort(), headersTimeoutMs);

  let upstream: Response;
  try {
    upstream = await fetchImpl(options.upstreamUrl, {
      cache: "no-store",
      signal: upstreamController.signal,
    });
  } catch {
    clearTimeout(headerTimer);
    return apkUnavailable();
  }
  clearTimeout(headerTimer);

  if (!upstream.ok || !upstream.body) {
    await upstream.body?.cancel().catch(() => undefined);
    return apkUnavailable();
  }

  const contentLengthHeader = upstream.headers.get("content-length");
  let declaredLength: number | null = null;
  if (contentLengthHeader !== null) {
    const trimmed = contentLengthHeader.trim();
    // Widersprüchliche oder nicht-numerische Längen sind kein vertrauenswürdiger
    // Upstream und werden wie eine zu große Quelle behandelt.
    if (!/^\d+$/.test(trimmed)) {
      await upstream.body.cancel().catch(() => undefined);
      upstreamController.abort();
      return apkUnavailable();
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maxBytes) {
      await upstream.body.cancel().catch(() => undefined);
      upstreamController.abort();
      return apkUnavailable();
    }
    declaredLength = parsed;
  }

  const reader = upstream.body.getReader();
  const startedAt = Date.now();
  let total = 0;

  async function abortUpstream() {
    upstreamController.abort();
    try {
      await reader.cancel();
    } catch {
      // Stream war bereits beendet.
    }
  }

  function fail(controller: ReadableStreamDefaultController<Uint8Array>, message: string) {
    try {
      controller.error(new Error(message));
    } catch {
      // Der Client hat die Übertragung bereits abgebrochen.
    }
  }

  const limitedStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const remainingTotal = totalTimeoutMs - (Date.now() - startedAt);
      if (remainingTotal <= 0) {
        await abortUpstream();
        fail(controller, "APK stream exceeded total time budget");
        return;
      }
      const waitMs = Math.min(idleTimeoutMs, remainingTotal);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
          timer = setTimeout(() => reject(new Error("APK stream idle timeout")), waitMs);
          reader.read().then(resolve, reject);
        });
      } catch (error) {
        if (timer) clearTimeout(timer);
        await abortUpstream();
        fail(controller, error instanceof Error ? error.message : "APK stream aborted");
        return;
      } finally {
        if (timer) clearTimeout(timer);
      }

      if (result.done) {
        if (declaredLength !== null && total !== declaredLength) {
          upstreamController.abort();
          fail(controller, "APK upstream length mismatch");
          return;
        }
        controller.close();
        return;
      }

      const chunk = result.value;
      if (!chunk || chunk.byteLength === 0) return;
      total += chunk.byteLength;

      if (total > maxBytes || (declaredLength !== null && total > declaredLength)) {
        await abortUpstream();
        fail(controller, "APK upstream exceeded announced or allowed size");
        return;
      }
      controller.enqueue(chunk);
    },
    async cancel() {
      await abortUpstream();
    },
  });

  const headers = new Headers({
    "content-type": "application/vnd.android.package-archive",
    "content-disposition": `attachment; filename="${options.fileName}"`,
    "cache-control": "public, max-age=300",
    "x-content-type-options": "nosniff",
  });
  if (declaredLength !== null) headers.set("content-length", String(declaredLength));

  return new Response(limitedStream, { status: 200, headers });
}
