/**
 * Every error the client throws for a failed API call is a RawfeedError.
 *
 * - `status`: the HTTP status, or `undefined` when no response arrived.
 * - `code`: the API's stable error code, e.g. `invalid_parameter` or
 *   `rate_limited`. New codes may be added, so treat it as an open string.
 * - `message`: the API's readable explanation.
 */
export class RawfeedError extends Error {
  readonly status: number | undefined;
  readonly code: string;
  readonly headers: Headers | undefined;

  constructor(
    message: string,
    options: { status?: number; code?: string; headers?: Headers; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.status = options.status;
    this.code = options.code ?? "unknown_error";
    this.headers = options.headers;
  }
}

/** 401 (or 403): the key is missing, invalid or disabled, or the plan doesn't allow the request. */
export class AuthenticationError extends RawfeedError {}

/** 400, 404 or 405: a parameter is unknown or has a value the API doesn't accept. */
export class InvalidRequestError extends RawfeedError {}

/**
 * 429: over the per-minute limit (`rate_limited`), the daily quota
 * (`daily_quota_exceeded`) or the plan's stream slots (`too_many_streams`).
 */
export class RateLimitError extends RawfeedError {
  /** Seconds to wait, from the Retry-After header, when the API sent one. */
  readonly retryAfter: number | undefined;

  constructor(
    message: string,
    options: { status?: number; code?: string; headers?: Headers; retryAfter?: number } = {},
  ) {
    super(message, options);
    this.retryAfter = options.retryAfter;
  }
}

/** 5xx, or any other unexpected response. */
export class APIError extends RawfeedError {}

/** No response: a network failure or a timeout. `cause` holds the underlying error. */
export class APIConnectionError extends RawfeedError {
  constructor(message: string, options: { cause?: unknown; code?: string } = {}) {
    super(message, { code: options.code ?? "connection_error", cause: options.cause });
  }
}

/** Parses Retry-After as seconds (or an HTTP date). */
export function parseRetryAfter(value: string | null): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const date = Date.parse(value);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, (date - Date.now()) / 1000);
}

/** Builds the right error from a non-2xx response. Never throws itself. */
export async function errorFromResponse(res: Response): Promise<RawfeedError> {
  let code: string | undefined;
  let message: string | undefined;
  let text = "";
  try {
    text = await res.text();
  } catch {
    // Body unreadable; fall through with the status only.
  }
  try {
    const body = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } };
    if (body && typeof body === "object" && body.error && typeof body.error === "object") {
      if (typeof body.error.code === "string") code = body.error.code;
      if (typeof body.error.message === "string") message = body.error.message;
    }
  } catch {
    // Not JSON, e.g. a proxy's HTML error page.
  }
  const status = res.status;
  const opts = { status, code, headers: res.headers };
  message ??= `HTTP ${status}${res.statusText ? ` ${res.statusText}` : ""}`;

  if (status === 429) {
    return new RateLimitError(message, {
      ...opts,
      retryAfter: parseRetryAfter(res.headers.get("retry-after")),
    });
  }
  if (status === 401 || status === 403) return new AuthenticationError(message, opts);
  if (status === 400 || status === 404 || status === 405 || status === 422) {
    return new InvalidRequestError(message, opts);
  }
  return new APIError(message, opts);
}
