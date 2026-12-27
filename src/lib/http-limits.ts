/**
 * Begrenzt das tatsächlich gelesene Anfrage-/Antwortvolumen.
 *
 * Content-Length ist nur ein Hinweis: Header können fehlen, falsch oder
 * widersprüchlich sein. Deshalb wird der Stream Byte für Byte gezählt, bei
 * Überschreitung abgebrochen und mit einer Gesamtfrist für langsame Bodies
 * versehen. Für Signaturen bleiben die rohen Bytes erhalten; Text wird streng
 * als UTF-8 dekodiert (inklusive BOM).
 */

export type BodyReadErrorKind =
  | "too_large"
  | "timeout"
  | "invalid_length"
  | "invalid_encoding"
  | "aborted";

export class BodyReadError extends Error {
  readonly kind: BodyReadErrorKind;

  constructor(kind: BodyReadErrorKind, message: string) {
    super(message);
    this.name = "BodyReadError";
    this.kind = kind;
  }
}

export type BodyLimitOptions = {
  /** Harte Obergrenze für tatsächlich gelesene Bytes. */
  maxBytes?: number;
  /** Gesamtfrist für das Lesen des gesamten Bodies in Millisekunden. */
  timeoutMs?: number;
};

export const DEFAULT_BODY_MAX_BYTES = 32 * 1024;
export const DEFAULT_BODY_TIMEOUT_MS = 10_000;

/**
 * Getrennte Grenzen je Aufrufart. JSON-Formulare bleiben klein; Webhooks
 * brauchen mehr Platz, weil Anbieter Metadaten und Signaturen mitschicken.
 */
export const BODY_LIMITS = {
  JSON_DEFAULT: { maxBytes: DEFAULT_BODY_MAX_BYTES, timeoutMs: DEFAULT_BODY_TIMEOUT_MS },
  JSON_SMALL: { maxBytes: 16 * 1024, timeoutMs: DEFAULT_BODY_TIMEOUT_MS },
  WEBHOOK_EMAIL: { maxBytes: 64 * 1024, timeoutMs: DEFAULT_BODY_TIMEOUT_MS },
  WEBHOOK_SNS: { maxBytes: 256 * 1024, timeoutMs: DEFAULT_BODY_TIMEOUT_MS },
  WEBHOOK_STRIPE: { maxBytes: 512 * 1024, timeoutMs: DEFAULT_BODY_TIMEOUT_MS },
} as const;

function parseDeclaredLength(header: string | null): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  // Mehrfache oder unstimmige Werte ("5, 6"), negative Werte oder Einheiten
  // sind kein gültiger Content-Length.
  if (!/^\d+$/.test(trimmed)) {
    throw new BodyReadError("invalid_length", "Ungültiger Content-Length-Header.");
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    throw new BodyReadError("invalid_length", "Ungültiger Content-Length-Header.");
  }
  return value;
}

async function cancelBody(request: Request): Promise<void> {
  if (!request.body) return;
  try {
    await request.body.cancel();
  } catch {
    // Ein bereits beendeter oder gesperrter Stream darf den Fehlerpfad nicht kippen.
  }
}

export async function readBodyBytes(
  request: Request,
  options: BodyLimitOptions = {},
): Promise<Uint8Array> {
  const maxBytes = options.maxBytes ?? DEFAULT_BODY_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_BODY_TIMEOUT_MS;
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new BodyReadError("invalid_length", "Ungültige Größengrenze.");
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new BodyReadError("timeout", "Ungültige Zeitgrenze.");
  }

  const declared = parseDeclaredLength(request.headers.get("content-length"));
  if (declared !== null && declared > maxBytes) {
    await cancelBody(request);
    throw new BodyReadError("too_large", "Die Anfrage ist zu groß.");
  }
  if (request.bodyUsed) {
    throw new BodyReadError("aborted", "Der Anfragebody wurde bereits gelesen.");
  }
  if (request.signal.aborted) {
    throw new BodyReadError("aborted", "Die Anfrage wurde abgebrochen.");
  }

  const reader = request.body?.getReader();
  if (!reader) {
    if (declared !== null && declared !== 0) {
      throw new BodyReadError("invalid_length", "Content-Length passt nicht zum Body.");
    }
    return new Uint8Array(0);
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  const deadline = Date.now() + timeoutMs;
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  request.signal.addEventListener("abort", onAbort, { once: true });

  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new BodyReadError("timeout", "Die Anfrage hat zu lange gedauert.");
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await new Promise<ReadableStreamReadResult<Uint8Array>>(
        (resolve, reject) => {
          timer = setTimeout(() => {
            reject(new BodyReadError("timeout", "Die Anfrage hat zu lange gedauert."));
          }, remaining);
          reader.read().then(resolve, reject);
        },
      ).finally(() => {
        if (timer) clearTimeout(timer);
      });

      if (result.done) break;
      const chunk = result.value;
      if (!chunk || chunk.byteLength === 0) continue;

      total += chunk.byteLength;
      if (declared !== null && total > declared) {
        throw new BodyReadError("invalid_length", "Content-Length passt nicht zum Body.");
      }
      if (total > maxBytes) {
        throw new BodyReadError("too_large", "Die Anfrage ist zu groß.");
      }
      chunks.push(chunk);
    }

    if (declared !== null && total !== declared) {
      throw new BodyReadError("invalid_length", "Content-Length passt nicht zum Body.");
    }

    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return combined;
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof BodyReadError) throw error;
    if (request.signal.aborted) {
      throw new BodyReadError("aborted", "Die Anfrage wurde abgebrochen.");
    }
    throw new BodyReadError("aborted", "Die Anfrage konnte nicht gelesen werden.");
  } finally {
    request.signal.removeEventListener("abort", onAbort);
  }
}

/** Liest rohe Bytes und dekodiert sie verlustfrei als UTF-8. */
export async function readBodyText(
  request: Request,
  options: BodyLimitOptions = {},
): Promise<string> {
  const bytes = await readBodyBytes(request, options);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new BodyReadError("invalid_encoding", "Der Body ist kein gültiges UTF-8.");
  }
}
