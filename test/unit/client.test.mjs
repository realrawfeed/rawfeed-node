import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  Rawfeed,
  RawfeedError,
  AuthenticationError,
  InvalidRequestError,
  RateLimitError,
  APIError,
  APIConnectionError,
  VERSION,
} from "../../dist/esm/index.js";
import { mockFetch, json, apiError, page, article, query } from "./helpers.mjs";

const KEY = "nk_test_key";
const meta = (total, p = 1, per_page = 20) => ({ total, page: p, per_page });

function client(fetch, opts = {}) {
  return new Rawfeed({ apiKey: KEY, baseUrl: "https://api.example.test", fetch, ...opts });
}

describe("requests", () => {
  test("news sends exactly the given params, joining lists and omitting undefined", async () => {
    const f = mockFetch(page([article(1)], meta(1)));
    const rf = client(f);
    const res = await rf.news({
      q: '"form 4" jefferies',
      search_in: ["title", "description"],
      sources: ["sec-edgar", "sec-insider"],
      domains: "reuters.com,bbc.co.uk",
      exclude_domains: ["example.com"],
      language: "en",
      category: "filings",
      country: "us",
      from: new Date("2026-11-21T12:00:00Z"),
      to: "2026-11-28",
      sort: "relevance",
      page: 2,
      per_page: 5,
      // left out:
      q2: undefined,
    });
    assert.equal(res.data.length, 1);
    assert.deepEqual(res.meta, meta(1));
    const call = f.calls[0];
    assert.equal(call.url.origin + call.url.pathname, "https://api.example.test/v1/news");
    assert.deepEqual(query(call), {
      q: '"form 4" jefferies',
      search_in: "title,description",
      sources: "sec-edgar,sec-insider",
      domains: "reuters.com,bbc.co.uk",
      exclude_domains: "example.com",
      language: "en",
      category: "filings",
      country: "us",
      from: "2026-11-21T12:00:00.000Z",
      to: "2026-11-28",
      sort: "relevance",
      page: "2",
      per_page: "5",
    });
    // Commas are sent as list separators.
    assert.match(call.url.search, /sources=sec-edgar%2Csec-insider|sources=sec-edgar,sec-insider/);
  });

  test("null, undefined and empty arrays are left out; no params means no query string", async () => {
    const f = mockFetch(page([], meta(0)));
    const rf = client(f);
    await rf.news({ q: undefined, sources: [], language: null });
    assert.equal(f.calls[0].url.search, "");
    await rf.headlines();
    assert.equal(f.calls[1].url.pathname, "/v1/news/headlines");
    assert.equal(f.calls[1].url.search, "");
  });

  test("each method hits its path", async () => {
    const f = mockFetch(page([], meta(0)));
    const rf = client(f);
    await rf.headlines({ country: "us", category: "business", per_page: 5 });
    await rf.filings({ q: '"8-K"', per_page: 1 });
    await rf.sources({ category: "filings" });
    assert.deepEqual(
      f.calls.map((c) => c.url.pathname),
      ["/v1/news/headlines", "/v1/news/filings", "/v1/news/sources"],
    );
    assert.deepEqual(query(f.calls[0]), { country: "us", category: "business", per_page: "5" });
    assert.deepEqual(query(f.calls[1]), { q: '"8-K"', per_page: "1" });
    assert.deepEqual(query(f.calls[2]), { category: "filings" });
  });

  test("sources returns data without meta", async () => {
    const src = { id: "sec-edgar", name: "SEC EDGAR filings", description: "", url: "https://www.sec.gov/", category: "filings", language: "en", country: null };
    const rf = client(mockFetch(json(200, { data: [src] })));
    assert.deepEqual(await rf.sources(), { data: [src] });
  });

  test("sends the key, Accept and User-Agent headers", async () => {
    const f = mockFetch(page([], meta(0)));
    await client(f).news();
    const h = f.calls[0].headers;
    assert.equal(h.get("x-api-key"), KEY);
    assert.equal(h.get("accept"), "application/json");
    assert.equal(h.get("user-agent"), `rawfeed-node/${VERSION}`);
    assert.equal(h.get("authorization"), null);
  });

  test("baseUrl trailing slashes are trimmed; default base URL", async () => {
    const f = mockFetch(page([], meta(0)));
    await client(f, { baseUrl: "http://127.0.0.1:9/" }).news();
    assert.equal(f.calls[0].url.href, "http://127.0.0.1:9/v1/news");
    const f2 = mockFetch(page([], meta(0)));
    await new Rawfeed({ apiKey: KEY, fetch: f2 }).news();
    assert.equal(f2.calls[0].url.href, "https://api.rawfeed.io/v1/news");
  });

  test("apiKey defaults to RAWFEED_API_KEY", async () => {
    const saved = process.env.RAWFEED_API_KEY;
    try {
      process.env.RAWFEED_API_KEY = "nk_from_env";
      const f = mockFetch(page([], meta(0)));
      await new Rawfeed({ fetch: f }).news();
      assert.equal(f.calls[0].headers.get("x-api-key"), "nk_from_env");
      delete process.env.RAWFEED_API_KEY;
      assert.throws(() => new Rawfeed({ fetch: f }), (e) => e instanceof AuthenticationError && e.code === "missing_api_key");
    } finally {
      if (saved === undefined) delete process.env.RAWFEED_API_KEY;
      else process.env.RAWFEED_API_KEY = saved;
    }
  });

  test("an invalid Date is rejected before sending", async () => {
    const f = mockFetch(page([], meta(0)));
    await assert.rejects(client(f).news({ from: new Date("nope") }), TypeError);
    assert.equal(f.calls.length, 0);
  });
});

describe("errors", () => {
  const cases = [
    [400, "invalid_parameter", InvalidRequestError],
    [401, "missing_api_key", AuthenticationError],
    [401, "invalid_api_key", AuthenticationError],
    [401, "api_key_disabled", AuthenticationError],
    [403, "forbidden", AuthenticationError],
    [404, "not_found", InvalidRequestError],
    [405, "method_not_allowed", InvalidRequestError],
    [429, "daily_quota_exceeded", RateLimitError],
    [429, "too_many_streams", RateLimitError],
    [500, "internal_error", APIError],
    [503, "service_unavailable", APIError],
  ];
  for (const [status, code, Cls] of cases) {
    test(`${status} ${code} -> ${Cls.name}`, async () => {
      const f = mockFetch(apiError(status, code, `msg ${code}`));
      const err = await client(f, { maxRetries: 0 }).news().catch((e) => e);
      assert.ok(err instanceof Cls, `got ${err?.constructor?.name}`);
      assert.ok(err instanceof RawfeedError);
      assert.equal(err.status, status);
      assert.equal(err.code, code);
      assert.equal(err.message, `msg ${code}`);
      assert.equal(err.name, Cls.name);
    });
  }

  test("a non-JSON error body still maps by status", async () => {
    const f = mockFetch(new Response("<html>Bad gateway</html>", { status: 502, statusText: "Bad Gateway" }));
    const err = await client(f, { maxRetries: 0 }).news().catch((e) => e);
    assert.ok(err instanceof APIError);
    assert.equal(err.status, 502);
    assert.equal(err.code, "unknown_error");
    assert.match(err.message, /502/);
  });

  test("RateLimitError carries retryAfter", async () => {
    const f = mockFetch(apiError(429, "daily_quota_exceeded", "over", { "Retry-After": "3600" }));
    const err = await client(f).news().catch((e) => e);
    assert.ok(err instanceof RateLimitError);
    assert.equal(err.retryAfter, 3600);
  });

  test("invalid JSON in a 200 response is an APIError", async () => {
    const f = mockFetch(new Response("not json", { status: 200 }));
    const err = await client(f).news().catch((e) => e);
    assert.ok(err instanceof APIError);
    assert.equal(err.code, "invalid_response");
    assert.equal(f.calls.length, 1);
  });
});

describe("retries", () => {
  test("429 rate_limited waits Retry-After seconds, then succeeds", async () => {
    const f = mockFetch(apiError(429, "rate_limited", "slow down", { "Retry-After": "1" }), page([article(1)], meta(1)));
    const res = await client(f).news();
    assert.equal(res.data.length, 1);
    assert.equal(f.calls.length, 2);
    const waited = f.calls[1].at - f.calls[0].at;
    assert.ok(waited >= 950, `waited ${waited} ms`);
    assert.ok(waited < 1900, `waited ${waited} ms`);
  });

  test("Retry-After: 0 retries straight away", async () => {
    const f = mockFetch(apiError(429, "rate_limited", "slow down", { "Retry-After": "0" }), page([], meta(0)));
    await client(f).news();
    assert.equal(f.calls.length, 2);
    assert.ok(f.calls[1].at - f.calls[0].at < 200);
  });

  test("daily_quota_exceeded is not retried", async () => {
    const f = mockFetch(apiError(429, "daily_quota_exceeded", "done for today", { "Retry-After": "0" }), page([], meta(0)));
    const err = await client(f).news().catch((e) => e);
    assert.ok(err instanceof RateLimitError);
    assert.equal(err.code, "daily_quota_exceeded");
    assert.equal(f.calls.length, 1);
  });

  test("too_many_streams is not retried", async () => {
    const f = mockFetch(apiError(429, "too_many_streams", "no slots", { "Retry-After": "0" }), page([], meta(0)));
    await assert.rejects(client(f).news(), RateLimitError);
    assert.equal(f.calls.length, 1);
  });

  test("a Retry-After longer than 60 s is not waited for", async () => {
    const f = mockFetch(apiError(429, "rate_limited", "slow", { "Retry-After": "120" }), page([], meta(0)));
    const err = await client(f).news().catch((e) => e);
    assert.ok(err instanceof RateLimitError);
    assert.equal(err.retryAfter, 120);
    assert.equal(f.calls.length, 1);
  });

  test("5xx is retried up to maxRetries, then thrown", async () => {
    const f = mockFetch(apiError(503, "service_unavailable", "restarting"));
    const err = await client(f, { maxRetries: 2 }).news().catch((e) => e);
    assert.ok(err instanceof APIError);
    assert.equal(err.status, 503);
    assert.equal(f.calls.length, 3);
  });

  test("5xx honours Retry-After when sent", async () => {
    const f = mockFetch(apiError(503, "service_unavailable", "restarting", { "Retry-After": "1" }), page([], meta(0)));
    await client(f).news();
    assert.ok(f.calls[1].at - f.calls[0].at >= 950);
  });

  test("4xx other than 429 is not retried", async () => {
    const f = mockFetch(apiError(400, "invalid_parameter", "bad"), page([], meta(0)));
    await assert.rejects(client(f).news(), InvalidRequestError);
    assert.equal(f.calls.length, 1);
  });

  test("network errors are retried and then thrown as APIConnectionError", async () => {
    const f = mockFetch(new TypeError("fetch failed"));
    const err = await client(f, { maxRetries: 1 }).news().catch((e) => e);
    assert.ok(err instanceof APIConnectionError);
    assert.equal(err.status, undefined);
    assert.equal(err.code, "connection_error");
    assert.ok(err.cause instanceof TypeError);
    assert.equal(f.calls.length, 2);
  });

  test("a network error then success", async () => {
    const f = mockFetch(new TypeError("fetch failed"), page([article(1)], meta(1)));
    const res = await client(f).news();
    assert.equal(res.data[0].title, "Title 1");
  });

  test("maxRetries: 0 makes one attempt", async () => {
    const f = mockFetch(apiError(429, "rate_limited", "slow", { "Retry-After": "0" }));
    await assert.rejects(client(f, { maxRetries: 0 }).news(), RateLimitError);
    assert.equal(f.calls.length, 1);
  });

  test("timeout gives APIConnectionError with code timeout", async () => {
    const hang = (url, init) =>
      new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
    const f = mockFetch(hang);
    const err = await client(f, { timeout: 50, maxRetries: 0 }).news().catch((e) => e);
    assert.ok(err instanceof APIConnectionError);
    assert.equal(err.code, "timeout");
  });

  test("the caller's signal aborts without retrying or wrapping", async () => {
    const hang = (url, init) =>
      new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
    const f = mockFetch(hang);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const err = await client(f).news({}, { signal: ac.signal }).catch((e) => e);
    assert.equal(err.name, "AbortError");
    assert.ok(!(err instanceof RawfeedError));
    assert.equal(f.calls.length, 1);
  });

  test("aborting during a retry wait stops it", async () => {
    const f = mockFetch(apiError(429, "rate_limited", "slow", { "Retry-After": "30" }));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const t0 = Date.now();
    const err = await client(f).news({}, { signal: ac.signal }).catch((e) => e);
    assert.equal(err.name, "AbortError");
    assert.ok(Date.now() - t0 < 1000);
  });
});
