import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Rawfeed, SSEParser, AuthenticationError, RateLimitError, InvalidRequestError, APIConnectionError } from "../../dist/esm/index.js";
import { mockFetch, sse, apiError, article } from "./helpers.mjs";

function client(fetch, opts = {}) {
  return new Rawfeed({ apiKey: "nk_test", baseUrl: "https://api.example.test", fetch, ...opts });
}

const ev = (id, a) => `id: ${id}\nevent: article\ndata: ${JSON.stringify(a)}\n\n`;
const HELLO = "retry: 10\n: connected\n\n";

describe("SSEParser", () => {
  test("parses events, comments, ids and retry", () => {
    const p = new SSEParser();
    const out = p.push("retry: 5000\n: connected\n\nid: 1-0\nevent: article\ndata: {\"a\":1}\n\n: ping\n\n");
    assert.equal(p.retry, 5000);
    assert.deepEqual(out, [{ event: "article", data: '{"a":1}', lastEventId: "1-0" }]);
  });

  test("handles chunks split anywhere, CRLF split across chunks, and multi-line data", () => {
    const text = "id: 7\r\nevent: gap\r\ndata: line1\r\ndata: line2\r\n\r\nevent: x\rdata:no-space\r\r";
    const all = [];
    const p = new SSEParser();
    for (const ch of text) all.push(...p.push(ch));
    assert.deepEqual(all, [
      { event: "gap", data: "line1\nline2", lastEventId: "7" },
      { event: "x", data: "no-space", lastEventId: "7" },
    ]);
  });

  test("an id takes effect only when its event completes", () => {
    const p = new SSEParser();
    p.lastEventId = "1-0";
    p.push("id: 2-0\nevent: article\ndata: {}");
    assert.equal(p.lastEventId, "1-0");
    p.reset();
    assert.equal(p.lastEventId, "1-0");
    assert.deepEqual(p.push("data: x\n\n"), [{ event: "message", data: "x", lastEventId: "1-0" }]);
    p.push("id: 3-0\n\n");
    assert.equal(p.lastEventId, "3-0");
  });

  test("strips a leading BOM; defaults the event type to message; skips events without data", () => {
    const p = new SSEParser();
    assert.deepEqual(p.push("﻿event: lonely\n\ndata: hi\n\n"), [{ event: "message", data: "hi", lastEventId: "" }]);
  });

  test("keeps an incomplete event until its blank line", () => {
    const p = new SSEParser();
    assert.deepEqual(p.push("event: article\ndata: {}"), []);
    assert.deepEqual(p.push("\n"), []);
    assert.equal(p.push("\n").length, 1);
  });
});

describe("stream()", () => {
  test("yields article events with ids and sends the filters", async () => {
    const f = mockFetch((url, init) =>
      sse([HELLO, ev("1-0", article(1)), ": ping\n\n", ev("2-0", article(2))], { hang: true, signal: init.signal }),
    );
    const got = [];
    for await (const e of client(f).stream({ sources: ["sec-edgar", "sec-insider"], q: "nvidia OR amd" })) {
      got.push(e);
      if (got.length === 2) break;
    }
    assert.deepEqual(got.map((e) => e.id), ["1-0", "2-0"]);
    assert.equal(got[1].article.title, "Title 2");
    const call = f.calls[0];
    assert.equal(call.url.pathname, "/v1/news/stream");
    assert.equal(call.url.searchParams.get("sources"), "sec-edgar,sec-insider");
    assert.equal(call.url.searchParams.get("q"), "nvidia OR amd");
    assert.equal(call.headers.get("accept"), "text/event-stream");
    assert.equal(call.headers.get("x-api-key"), "nk_test");
    assert.equal(call.headers.get("last-event-id"), null);
  });

  test("reconnects after a drop and resumes with Last-Event-ID", async () => {
    const f = mockFetch(
      () => sse([HELLO, ev("1-0", article(1)), ev("2-0", article(2))]), // ends: dropped
      (url, init) => sse([HELLO, ev("3-0", article(3))], { hang: true, signal: init.signal }),
    );
    const ids = [];
    for await (const e of client(f).stream({ category: "filings" })) {
      ids.push(e.id);
      if (ids.length === 3) break;
    }
    assert.deepEqual(ids, ["1-0", "2-0", "3-0"]);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].headers.get("last-event-id"), "2-0");
    assert.equal(f.calls[1].url.searchParams.get("category"), "filings");
    assert.equal(f.calls[1].url.searchParams.get("last_event_id"), null);
  });

  test("lastEventId option resumes from the first request; a cut mid-event doesn't advance the id", async () => {
    const f = mockFetch(
      () => sse([HELLO, ev("5-0", article(5)), 'id: 6-0\nevent: article\ndata: {"tru']),
      (url, init) => {
        // Serve what comes after the id the client asks for.
        const after = new Headers(init.headers).get("last-event-id");
        const next = after === "5-0" ? [ev("6-0", article(6))] : [];
        return sse([HELLO, ...next], { hang: true, signal: init.signal });
      },
    );
    const ids = [];
    for await (const e of client(f).stream({}, { lastEventId: "4-0" })) {
      ids.push(e.id);
      if (ids.length === 2) break;
    }
    assert.deepEqual(ids, ["5-0", "6-0"]);
    assert.equal(f.calls[0].headers.get("last-event-id"), "4-0");
    assert.equal(f.calls[1].headers.get("last-event-id"), "5-0");
  });

  test("an event without an id line keeps the previous id", async () => {
    const f = mockFetch((url, init) =>
      sse([HELLO, `event: article\ndata: ${JSON.stringify(article(1))}\n\n`], { hang: true, signal: init.signal }),
    );
    for await (const e of client(f).stream({}, { lastEventId: "3-0" })) {
      assert.equal(e.id, "3-0");
      break;
    }
  });

  test("gap events go to onGap", async () => {
    const f = mockFetch((url, init) =>
      sse([HELLO, 'event: gap\ndata: {"code":"events_missed","message":"backfill"}\n\n', ev("9-0", article(9))], {
        hang: true,
        signal: init.signal,
      }),
    );
    const gaps = [];
    for await (const e of client(f).stream({}, { lastEventId: "0-0", onGap: (d) => gaps.push(d) })) {
      assert.equal(e.id, "9-0");
      break;
    }
    assert.deepEqual(gaps, [{ code: "events_missed", message: "backfill" }]);
  });

  test("close with a retryable code reconnects", async () => {
    const f = mockFetch(
      () => sse([HELLO, ev("1-0", article(1)), 'event: close\ndata: {"code":"slow_consumer","message":"too slow"}\n\n'], { hang: true }),
      (url, init) => sse([HELLO, ev("2-0", article(2))], { hang: true, signal: init.signal }),
    );
    const ids = [];
    for await (const e of client(f).stream()) {
      ids.push(e.id);
      if (ids.length === 2) break;
    }
    assert.deepEqual(ids, ["1-0", "2-0"]);
    assert.equal(f.calls[1].headers.get("last-event-id"), "1-0");
  });

  test("close with api_key_disabled throws AuthenticationError", async () => {
    const f = mockFetch(() =>
      sse([HELLO, ev("1-0", article(1)), 'event: close\ndata: {"code":"api_key_disabled","message":"revoked"}\n\n'], { hang: true }),
    );
    const ids = [];
    await assert.rejects(
      async () => {
        for await (const e of client(f).stream()) ids.push(e.id);
      },
      (e) => e instanceof AuthenticationError && e.code === "api_key_disabled" && e.message === "revoked",
    );
    assert.deepEqual(ids, ["1-0"]);
    assert.equal(f.calls.length, 1);
  });

  test("connection errors: 401 and 400 throw at once; too_many_streams on first connect throws", async () => {
    for (const [res, Cls] of [
      [apiError(401, "invalid_api_key"), AuthenticationError],
      [apiError(400, "invalid_parameter"), InvalidRequestError],
      [apiError(429, "too_many_streams", "full", { "Retry-After": "0" }), RateLimitError],
    ]) {
      const f = mockFetch(res);
      await assert.rejects(async () => {
        for await (const _ of client(f).stream()) {
        }
      }, Cls);
      assert.equal(f.calls.length, 1);
    }
  });

  test("429 rate_limited and 503 on connect are retried", async () => {
    const f = mockFetch(
      apiError(429, "rate_limited", "slow", { "Retry-After": "0" }),
      apiError(503, "service_unavailable", "restart", { "Retry-After": "0" }),
      (url, init) => sse([HELLO, ev("1-0", article(1))], { hang: true, signal: init.signal }),
    );
    for await (const e of client(f).stream()) {
      assert.equal(e.id, "1-0");
      break;
    }
    assert.equal(f.calls.length, 3);
  });

  test("before the first connection, failures are bounded by maxRetries", async () => {
    const f = mockFetch(apiError(503, "service_unavailable", "down", { "Retry-After": "0" }));
    await assert.rejects(async () => {
      for await (const _ of client(f, { maxRetries: 1 }).stream()) {
      }
    }, { status: 503 });
    assert.equal(f.calls.length, 2);
  });

  test("once connected, maxReconnects bounds failed attempts in a row", async () => {
    const f = mockFetch(
      () => sse([HELLO, ev("1-0", article(1))]), // connects, then ends
      apiError(503, "service_unavailable", "down", { "Retry-After": "0" }),
    );
    const ids = [];
    await assert.rejects(async () => {
      for await (const e of client(f, { maxRetries: 0 }).stream({}, { maxReconnects: 3 })) ids.push(e.id);
    }, { status: 503 });
    assert.deepEqual(ids, ["1-0"]);
    assert.equal(f.calls.length, 1 + 4);
  });

  test("once connected, too_many_streams on reconnect is retried", async () => {
    const f = mockFetch(
      () => sse([HELLO, ev("1-0", article(1))]),
      apiError(429, "too_many_streams", "slot still held", { "Retry-After": "0" }),
      (url, init) => sse([HELLO, ev("2-0", article(2))], { hang: true, signal: init.signal }),
    );
    const ids = [];
    for await (const e of client(f).stream()) {
      ids.push(e.id);
      if (ids.length === 2) break;
    }
    assert.deepEqual(ids, ["1-0", "2-0"]);
    assert.equal(f.calls.length, 3);
  });

  test("network errors on connect are retried, then thrown as APIConnectionError", async () => {
    const f = mockFetch(new TypeError("fetch failed"));
    await assert.rejects(async () => {
      for await (const _ of client(f, { maxRetries: 1 }).stream()) {
      }
    }, APIConnectionError);
    assert.equal(f.calls.length, 2);
  });

  test("a slow loop body doesn't count as an idle connection", async () => {
    const f = mockFetch((url, init) =>
      sse([HELLO, ev("1-0", article(1)), ev("2-0", article(2))], { hang: true, signal: init.signal }),
    );
    const ids = [];
    for await (const e of client(f).stream({}, { idleTimeout: 50 })) {
      ids.push(e.id);
      if (ids.length === 2) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.deepEqual(ids, ["1-0", "2-0"]);
    assert.equal(f.calls.length, 1);
  });

  test("breaking out cancels the response body and aborts the request", async () => {
    let cancelled = false;
    let reqSignal;
    const f = mockFetch((url, init) => {
      reqSignal = init.signal;
      return sse([HELLO, ev("1-0", article(1))], { hang: true, onCancel: () => (cancelled = true) });
    });
    for await (const _ of client(f).stream()) break;
    assert.ok(cancelled, "body cancelled");
    assert.ok(reqSignal.aborted, "request aborted");
  });

  test("aborting the signal ends the iterator quietly and frees the connection", async () => {
    let reqSignal;
    const f = mockFetch((url, init) => {
      reqSignal = init.signal;
      return sse([HELLO, ev("1-0", article(1))], { hang: true, signal: init.signal });
    });
    const ac = new AbortController();
    const ids = [];
    for await (const e of client(f).stream({}, { signal: ac.signal })) {
      ids.push(e.id);
      setTimeout(() => ac.abort(), 10);
    }
    assert.deepEqual(ids, ["1-0"]);
    assert.ok(reqSignal.aborted);
    assert.equal(f.calls.length, 1);
  });

  test("an idle connection is dropped and reopened", async () => {
    const f = mockFetch(
      (url, init) => sse([HELLO, ev("1-0", article(1))], { hang: true, signal: init.signal }),
      (url, init) => sse([HELLO, ev("2-0", article(2))], { hang: true, signal: init.signal }),
    );
    const ids = [];
    for await (const e of client(f).stream({}, { idleTimeout: 50 })) {
      ids.push(e.id);
      if (ids.length === 2) break;
    }
    assert.deepEqual(ids, ["1-0", "2-0"]);
    assert.equal(f.calls[1].headers.get("last-event-id"), "1-0");
  });

  test("the request timeout covers connecting only, not the open stream", async () => {
    const f = mockFetch((url, init) =>
      sse([HELLO], { hang: true, signal: init.signal }),
    );
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const ids = [];
    for await (const e of client(f, { timeout: 30 }).stream({}, { signal: ac.signal, idleTimeout: 0 })) ids.push(e.id);
    assert.equal(f.calls.length, 1, "no reconnect although the stream outlived timeout");
  });
});
