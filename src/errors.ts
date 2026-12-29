export type CayeError = Error & {
  code?: string;
  retry_after?: number;
};

export function failure(code: string, message: string, retryAfter?: number): CayeError {
  const err = new Error(message) as CayeError;
  err.code = code;
  if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) {
    err.retry_after = Math.ceil(retryAfter);
  }
  return err;
}

export function limited(service: string, headers?: Record<string, string>): CayeError {
  const raw = headers ? headers["retry-after"] ?? headers["Retry-After"] : undefined;
  const wait = raw !== undefined ? Number(raw) : NaN;
  return failure(
    "rate-limited",
    `${service} rate limit reached.`,
    Number.isFinite(wait) && wait > 0 ? wait : undefined,
  );
}

export function errorCodeOf(error: unknown): string {
  if (error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return "";
}
