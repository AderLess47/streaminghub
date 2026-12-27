import { NextResponse } from "next/server";
import { ZodError, type ZodTypeAny, type output } from "zod";
import { BODY_LIMITS, BodyReadError, readBodyText, type BodyLimitOptions } from "./http-limits";

export { isSameOrigin } from "./request-origin";
export { clientIp } from "./client-ip";

export type ApiErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "forbidden"
  | "premium_required"
  | "not_found"
  | "rate_limited"
  | "conflict"
  | "not_configured"
  | "consent_required"
  | "server_error";

const statusByCode: Record<ApiErrorCode, number> = {
  invalid_request: 400,
  unauthorized: 401,
  forbidden: 403,
  premium_required: 402,
  not_found: 404,
  rate_limited: 429,
  conflict: 409,
  not_configured: 503,
  consent_required: 400,
  server_error: 500,
};

export function json<T>(data: T, init?: ResponseInit) {
  return NextResponse.json(data, {
    ...init,
    headers: { "cache-control": "no-store", ...(init?.headers ?? {}) },
  });
}

export function apiError(
  code: ApiErrorCode,
  message: string,
  extra?: Record<string, unknown>,
) {
  return json({ error: { code, message, ...extra } }, { status: statusByCode[code] });
}

function bodyErrorMessage(error: BodyReadError): string {
  switch (error.kind) {
    case "too_large":
      return "Die Anfrage ist zu groß.";
    case "timeout":
      return "Die Anfrage hat zu lange gedauert.";
    case "invalid_length":
      return "Ungültige Länge der Anfrage.";
    default:
      return "Ungültiger JSON-Body.";
  }
}

export async function parseBody<S extends ZodTypeAny>(
  request: Request,
  schema: S,
  options: BodyLimitOptions = {},
): Promise<
  { ok: true; data: output<S> } | { ok: false; response: NextResponse }
> {
  let payload: string;
  try {
    payload = await readBodyText(request, {
      maxBytes: options.maxBytes ?? BODY_LIMITS.JSON_DEFAULT.maxBytes,
      timeoutMs: options.timeoutMs ?? BODY_LIMITS.JSON_DEFAULT.timeoutMs,
    });
  } catch (error) {
    if (error instanceof BodyReadError) {
      return {
        ok: false,
        response: apiError("invalid_request", bodyErrorMessage(error)),
      };
    }
    return {
      ok: false,
      response: apiError("invalid_request", "Ungültiger JSON-Body."),
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return { ok: false, response: apiError("invalid_request", "Ungültiger JSON-Body.") };
  }
  try {
    return { ok: true, data: schema.parse(raw) };
  } catch (error) {
    if (error instanceof ZodError) {
      const fields = error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      }));
      return {
        ok: false,
        response: apiError("invalid_request", "Bitte prüfe deine Eingaben.", { fields }),
      };
    }
    return { ok: false, response: apiError("invalid_request", "Ungültige Anfrage.") };
  }
}

export function tooManyRequests(retryAfterSeconds: number) {
  return json(
    {
      error: {
        code: "rate_limited",
        message: "Zu viele Anfragen. Bitte versuche es später erneut.",
      },
    },
    { status: 429, headers: { "retry-after": String(retryAfterSeconds) } },
  );
}
