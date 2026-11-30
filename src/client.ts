import {
  APIConnectionError,
  APIError,
  AuthenticationError,
  InvalidRequestError,
  RateLimitError,
  RawfeedError,
  errorFromResponse,
  parseRetryAfter,
} from "./errors.js";
import { SSEParser } from "./sse.js";
import type {
  Article,
  ErrorDetail,
  FilingsParams,
  HeadlinesParams,
  NewsParams,
  Page,
  SourceList,
  SourcesParams,
  StreamEvent,
  StreamParams,
} from "./types.js";
import { VERSION } from "./version.js";

export const DEFAULT_BASE_URL = "https://api.rawfeed.io";

/** The API never pages past this many results (`page × per_page`). */
export const MAX_RESULTS = 10_000;

export interface ClientOptions {
  /** Your API key (`nk_…`). Defaults to the RAWFEED_API_KEY environment variable where there is one. */
  apiKey?: string;
  /** Default https://api.rawfeed.io. */
  baseUrl?: string;
  /** Milliseconds before a request is abandoned. For streams, it covers connecting only. Default 30000. */
  timeout?: number;
  /** Retries after a failed attempt (429 rate_limited, 5xx, network errors). Default 2. */
  maxRetries?: number;
  /** A fetch implementation to use instead of the global one. */
  fetch?: typeof fetch;
}

export interface RequestOptions {
  /** Cancels the request (and any retry wait). */
  signal?: AbortSignal;
}

export interface StreamOptions {
  /** Ends the stream: the iterator finishes without an error. */
  signal?: AbortSignal;
  /** Resume after this event id, e.g. the `id` of the last event a previous run saw. */
  lastEventId?: string;
  /**
   * Called on a `gap` event: some events since the resume point are no longer
   * available. Backfill with `news()` if you need them.
   */
  onGap?: (detail: ErrorDetail) => void;
  /** Reconnect when nothing (not even a ping) arrives for this many ms. Default 45000; 0 turns it off. */
  idleTimeout?: number;
  /**
   * Once connected, give up after this many failed reconnection attempts in a
   * row. Default: never give up. Before the first connection succeeds, the
   * client's `maxRetries` applies instead.
   */
  maxReconnects?: number;
}

type Params = Record<string, unknown>;

const RETRY_AFTER_LIMIT_SECONDS = 60;

/** close/connection codes after which reconnecting a stream can't help. */
const FATAL_STREAM_CODES = new Set([
  "missing_api_key",
  "invalid_api_key",
  "api_key_disabled",
  "daily_quota_exceeded",
  "invalid_parameter",
]);

function readEnvKey(): string | undefined {
  try {
    const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    const v = p?.env?.RAWFEED_API_KEY;
    return v ? v : undefined;
  } catch {
    // e.g. Deno without --allow-env
    return undefined;
  }
}

/** Serialises params: arrays become comma-separated, Dates ISO 8601, undefined/null are left out. */
export function buildQuery(params: Params | undefined): string {
  const search = new URLSearchParams();
  if (!params) return "";
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    let s: string;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      s = value.map(String).join(",");
    } else if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) throw new TypeError(`${key} is an invalid Date`);
      s = value.toISOString();
    } else {
      s = String(value);
    }
    search.append(key, s);
  }
  const q = search.toString();
  return q ? `?${q}` : "";
}

function isRetryable(err: RawfeedError): boolean {
  if (err instanceof APIConnectionError) return true;
  if (err instanceof RateLimitError) return err.code === "rate_limited";
  return err.status !== undefined && err.status >= 500;
}

function retryAfterOf(err: RawfeedError): number | undefined {
  if (err instanceof RateLimitError) return err.retryAfter;
  return parseRetryAfter(err.headers?.get("retry-after") ?? null);
}

function backoff(attempt: number): number {
  const base = Math.min(500 * 2 ** attempt, 8000);
  return base / 2 + Math.random() * (base / 2);
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** An AbortController that follows an outer signal, plus an optional timer. */
class Linked {
  readonly controller = new AbortController();
  timedOut = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly onAbort = () => this.controller.abort(abortError(this.outer!));

  constructor(private readonly outer: AbortSignal | undefined) {
    if (outer) {
      if (outer.aborted) this.controller.abort(abortError(outer));
      else outer.addEventListener("abort", this.onAbort, { once: true });
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  startTimer(ms: number): void {
    this.clearTimer();
    if (ms > 0 && Number.isFinite(ms)) {
      this.timer = setTimeout(() => {
        this.timedOut = true;
        this.controller.abort(Object.assign(new Error("Timed out"), { name: "TimeoutError" }));
      }, ms);
    }
  }

  clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  dispose(): void {
    this.clearTimer();
    this.outer?.removeEventListener("abort", this.onAbort);
    if (!this.controller.signal.aborted) this.controller.abort();
  }
}

function errorFromDetail(detail: ErrorDetail): RawfeedError {
  const opts = { code: detail.code };
  switch (detail.code) {
    case "missing_api_key":
    case "invalid_api_key":
    case "api_key_disabled":
      return new AuthenticationError(detail.message, opts);
    case "daily_quota_exceeded":
      return new RateLimitError(detail.message, opts);
    case "invalid_parameter":
      return new InvalidRequestError(detail.message, opts);
    default:
      return new APIError(detail.message, opts);
  }
}

function parseDetail(data: string): ErrorDetail {
  try {
    const v = JSON.parse(data) as Partial<ErrorDetail>;
    return { code: String(v.code ?? "unknown_error"), message: String(v.message ?? "") };
  } catch {
    return { code: "unknown_error", message: data };
  }
}

/**
 * The Rawfeed API client. Use it server-side: an API key in browser
 * code is visible to anyone who loads the page.
 */
export class Rawfeed {
  readonly baseUrl: string;
  readonly timeout: number;
  readonly maxRetries: number;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;

  constructor(options: ClientOptions = {}) {
    const apiKey = options.apiKey ?? readEnvKey();
    if (!apiKey) {
      throw new AuthenticationError(
        "No API key: pass { apiKey } or set the RAWFEED_API_KEY environment variable.",
        { code: "missing_api_key" },
      );
    }
    this.#apiKey = apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeout = options.timeout ?? 30_000;
    this.maxRetries = Math.max(0, options.maxRetries ?? 2);
    const f = options.fetch ?? (globalThis as { fetch?: typeof fetch }).fetch;
    if (typeof f !== "function") {
      throw new TypeError("No global fetch: use Node 18+, Deno or Bun, or pass { fetch }.");
    }
    this.#fetch = f;
  }

  /** Searches every article and filing within your plan's history. `GET /v1/news` */
  news(params: NewsParams = {}, options: RequestOptions = {}): Promise<Page<Article>> {
    return this.get<Page<Article>>("/v1/news", params, options);
  }

  /** The latest articles, from the last 48 hours. `GET /v1/news/headlines` */
  headlines(params: HeadlinesParams = {}, options: RequestOptions = {}): Promise<Page<Article>> {
    return this.get<Page<Article>>("/v1/news/headlines", params, options);
  }

  /** Searches SEC filings (sources sec-edgar and sec-insider). `GET /v1/news/filings` */
  filings(params: FilingsParams = {}, options: RequestOptions = {}): Promise<Page<Article>> {
    return this.get<Page<Article>>("/v1/news/filings", params, options);
  }

  /** Every source you can query. `GET /v1/news/sources` */
  sources(params: SourcesParams = {}, options: RequestOptions = {}): Promise<SourceList> {
    return this.get<SourceList>("/v1/news/sources", params, options);
  }

  /** Every matching article, page by page, up to the API's 10,000-result limit. */
  iterNews(params: NewsParams = {}, options: RequestOptions = {}): AsyncGenerator<Article, void, undefined> {
    return this.paginate("/v1/news", params, options);
  }

  /** Every matching headline, page by page. */
  iterHeadlines(params: HeadlinesParams = {}, options: RequestOptions = {}): AsyncGenerator<Article, void, undefined> {
    return this.paginate("/v1/news/headlines", params, options);
  }

  /** Every matching filing, page by page, up to the API's 10,000-result limit. */
  iterFilings(params: FilingsParams = {}, options: RequestOptions = {}): AsyncGenerator<Article, void, undefined> {
    return this.paginate("/v1/news/filings", params, options);
  }

  /**
   * New articles as they're added, over server-sent events (`GET /v1/news/stream`).
   * Reconnects after a dropped connection or a retryable `close`, resuming
   * from the last event id. Throws on a non-retryable error, such as a
   * disabled key. Aborting `signal` (or breaking out of the loop) closes the
   * connection and frees the stream slot.
   */
  async *stream(params: StreamParams = {}, options: StreamOptions = {}): AsyncGenerator<StreamEvent, void, undefined> {
    const { signal } = options;
    const idleTimeout = options.idleTimeout ?? 45_000;
    const maxReconnects = options.maxReconnects ?? Infinity;
    const url = this.baseUrl + "/v1/news/stream" + buildQuery(params as Params);
    const parser = new SSEParser();
    parser.lastEventId = options.lastEventId ?? "";
    let failures = 0;
    let connectedBefore = false;

    while (!signal?.aborted) {
      const link = new Linked(signal);
      let delay: number;
      try {
        // Connect, with the timeout covering only the wait for headers.
        let res: Response | undefined;
        let failure: RawfeedError | undefined;
        link.startTimer(this.timeout);
        try {
          const headers = this.headers("text/event-stream");
          if (parser.lastEventId) headers["Last-Event-ID"] = parser.lastEventId;
          res = await this.#fetch(url, { headers, signal: link.signal });
        } catch (e) {
          if (signal?.aborted) return;
          failure = this.connectionError(e, link.timedOut);
        }
        link.clearTimer();

        if (res && !res.ok) {
          failure = await errorFromResponse(res);
          res = undefined;
        } else if (res && !res.body) {
          failure = new APIError("The stream response had no body.", { status: res.status });
          res = undefined;
        }

        if (!res) {
          const err = failure!;
          const retryable =
            isRetryable(err) || (connectedBefore && err.code === "too_many_streams");
          failures++;
          // Until the first connection succeeds, give up after maxRetries, as for
          // requests, so a wrong key or URL fails fast; after that, maxReconnects.
          const limit = connectedBefore ? maxReconnects : this.maxRetries;
          if (!retryable || failures > limit) throw err;
          const ra = retryAfterOf(err);
          delay = ra !== undefined ? ra * 1000 : Math.max(parser.retry ?? 0, backoff(failures - 1) * 4);
        } else {
          connectedBefore = true;
          failures = 0;
          parser.reset();
          const reader = res.body!.getReader();
          const decoder = new TextDecoder();
          try {
            for (;;) {
              link.startTimer(idleTimeout);
              let chunk;
              try {
                chunk = await reader.read();
              } catch {
                break; // dropped, or idle: reconnect
              }
              // The idle timer covers waiting for the server, not the caller's loop body.
              link.clearTimer();
              if (chunk.done) break;
              let closed = false;
              for (const msg of parser.push(decoder.decode(chunk.value, { stream: true }))) {
                if (msg.event === "article") {
                  let article: Article;
                  try {
                    article = JSON.parse(msg.data) as Article;
                  } catch (e) {
                    throw new APIError("The stream sent an article that isn't valid JSON.", { code: "invalid_response", cause: e });
                  }
                  yield { id: msg.lastEventId, article };
                } else if (msg.event === "gap") {
                  options.onGap?.(parseDetail(msg.data));
                } else if (msg.event === "close") {
                  const detail = parseDetail(msg.data);
                  if (FATAL_STREAM_CODES.has(detail.code)) throw errorFromDetail(detail);
                  closed = true;
                }
              }
              if (closed) break;
            }
          } finally {
            link.clearTimer();
            reader.cancel().catch(() => {});
          }
          delay = parser.retry ?? 5000;
        }
      } finally {
        link.dispose();
      }
      if (signal?.aborted) return;
      try {
        await sleep(delay, signal);
      } catch {
        return;
      }
    }
  }

  private headers(accept: string): Record<string, string> {
    const h: Record<string, string> = {
      Accept: accept,
      "X-Api-Key": this.#apiKey,
    };
    // Browsers don't allow setting User-Agent; only send it elsewhere.
    if (typeof (globalThis as { document?: unknown }).document === "undefined") {
      h["User-Agent"] = `rawfeed-node/${VERSION}`;
    }
    return h;
  }

  private connectionError(e: unknown, timedOut: boolean): APIConnectionError {
    if (timedOut) {
      return new APIConnectionError(`The request timed out after ${this.timeout} ms.`, { cause: e, code: "timeout" });
    }
    const detail = e instanceof Error ? e.message : String(e);
    return new APIConnectionError(`Couldn't reach the API: ${detail}`, { cause: e });
  }

  private async get<T>(path: string, params: object, options: RequestOptions): Promise<T> {
    const url = this.baseUrl + path + buildQuery(params as Params);
    const { signal } = options;
    for (let attempt = 0; ; attempt++) {
      const link = new Linked(signal);
      link.startTimer(this.timeout);
      let err: RawfeedError;
      try {
        const res = await this.#fetch(url, { headers: this.headers("application/json"), signal: link.signal });
        if (res.ok) {
          const text = await res.text();
          try {
            return JSON.parse(text) as T;
          } catch (e) {
            throw new APIError("The API sent a response that isn't valid JSON.", {
              status: res.status,
              code: "invalid_response",
              headers: res.headers,
              cause: e,
            });
          }
        }
        err = await errorFromResponse(res);
      } catch (e) {
        if (signal?.aborted) throw abortError(signal);
        if (e instanceof RawfeedError) throw e;
        err = this.connectionError(e, link.timedOut);
      } finally {
        link.dispose();
      }

      if (attempt >= this.maxRetries || !isRetryable(err)) throw err;
      const ra = retryAfterOf(err);
      if (ra !== undefined && ra > RETRY_AFTER_LIMIT_SECONDS) throw err;
      await sleep(ra !== undefined ? ra * 1000 : backoff(attempt), signal);
    }
  }

  private async *paginate(path: string, input: object, options: RequestOptions): AsyncGenerator<Article, void, undefined> {
    const params = input as Params;
    let page = typeof params.page === "number" ? params.page : 1;
    for (;;) {
      const res = await this.get<Page<Article>>(path, { ...params, page }, options);
      for (const article of res.data) yield article;
      const perPage = res.meta.per_page;
      if (res.data.length === 0 || res.data.length < perPage) return;
      if (page * perPage >= res.meta.total) return;
      if ((page + 1) * perPage > MAX_RESULTS) return;
      page++;
    }
  }
}
