import { test } from "node:test";
import assert from "node:assert/strict";
import { Rawfeed } from "../../dist/esm/index.js";
import { mockFetch, page, article, query } from "./helpers.mjs";

function client(fetch) {
  return new Rawfeed({ apiKey: "nk_test", baseUrl: "https://api.example.test", fetch });
}

// Serves `total` articles, `per_page` at a time.
function pagedServer(total, cap = Infinity) {
  return (url) => {
    const p = Number(url.searchParams.get("page") ?? 1);
    const per = Number(url.searchParams.get("per_page") ?? 20);
    const start = (p - 1) * per;
    const n = Math.max(0, Math.min(per, total - start));
    const data = Array.from({ length: n }, (_, i) => article(start + i + 1));
    return page(data, { total: Math.min(total, cap), page: p, per_page: per });
  };
}

async function collect(iter) {
  const out = [];
  for await (const x of iter) out.push(x);
  return out;
}

test("iterNews walks every page until total", async () => {
  const f = mockFetch(pagedServer(7));
  const items = await collect(client(f).iterNews({ q: "x", per_page: 3 }));
  assert.deepEqual(items.map((a) => a.title), [1, 2, 3, 4, 5, 6, 7].map((n) => `Title ${n}`));
  assert.deepEqual(f.calls.map((c) => c.url.searchParams.get("page")), ["1", "2", "3"]);
  for (const c of f.calls) assert.deepEqual(Object.keys(query(c)).sort(), ["page", "per_page", "q"]);
});

test("iterFilings uses /v1/news/filings and stops on an exact multiple without an extra call", async () => {
  const f = mockFetch(pagedServer(6));
  const items = await collect(client(f).iterFilings({ per_page: 3 }));
  assert.equal(items.length, 6);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every((c) => c.url.pathname === "/v1/news/filings"));
});

test("iterHeadlines uses /v1/news/headlines", async () => {
  const f = mockFetch(pagedServer(2));
  const items = await collect(client(f).iterHeadlines({ category: "business" }));
  assert.equal(items.length, 2);
  assert.equal(f.calls[0].url.pathname, "/v1/news/headlines");
});

test("starts at the given page", async () => {
  const f = mockFetch(pagedServer(10));
  const items = await collect(client(f).iterNews({ page: 3, per_page: 3 }));
  assert.deepEqual(items.map((a) => a.title), ["Title 7", "Title 8", "Title 9", "Title 10"]);
});

test("stops on an empty or short page even if total is larger", async () => {
  const f = mockFetch(page([article(1), article(2)], { total: 50, page: 1, per_page: 5 }));
  const items = await collect(client(f).iterNews({ per_page: 5 }));
  assert.equal(items.length, 2);
  assert.equal(f.calls.length, 1);
});

test("stops at the 10,000-result cap", async () => {
  // per_page 3000: pages 1-3 hold 9000; page 4 would pass 10,000.
  const f = mockFetch(pagedServer(50_000, 10_000));
  const items = await collect(client(f).iterNews({ per_page: 3000 }));
  assert.equal(items.length, 9000);
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((c) => Number(c.url.searchParams.get("page")) * 3000 <= 10_000));
});

test("breaking out early makes no further requests", async () => {
  const f = mockFetch(pagedServer(100));
  for await (const a of client(f).iterNews({ per_page: 10 })) {
    if (a.title === "Title 4") break;
  }
  assert.equal(f.calls.length, 1);
});

test("an error on a later page is thrown from the loop", async () => {
  let n = 0;
  const f = mockFetch((url) => {
    n++;
    if (n === 1) return page([article(1)], { total: 2, page: 1, per_page: 1 });
    return new Response(JSON.stringify({ error: { code: "invalid_parameter", message: "bad" } }), { status: 400 });
  });
  const seen = [];
  await assert.rejects(async () => {
    for await (const a of client(f).iterNews({ per_page: 1 })) seen.push(a);
  }, { code: "invalid_parameter" });
  assert.equal(seen.length, 1);
});
