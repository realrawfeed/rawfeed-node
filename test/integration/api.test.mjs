// Runs against a real server. Skipped unless RAWFEED_API_KEY and RAWFEED_BASE_URL are set:
//   RAWFEED_API_KEY=nk_… RAWFEED_BASE_URL=https://api.rawfeed.io npm run test:integration
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Rawfeed, AuthenticationError, InvalidRequestError } from "../../dist/esm/index.js";

const { RAWFEED_API_KEY, RAWFEED_BASE_URL } = process.env;
const skip = !RAWFEED_API_KEY || !RAWFEED_BASE_URL ? "set RAWFEED_API_KEY and RAWFEED_BASE_URL to run" : false;

const rf = skip ? undefined : new Rawfeed({ apiKey: RAWFEED_API_KEY, baseUrl: RAWFEED_BASE_URL });

function assertArticle(a) {
  assert.equal(typeof a.source.id, "string");
  assert.equal(typeof a.source.name, "string");
  assert.equal(typeof a.title, "string");
  assert.equal(typeof a.url, "string");
  assert.match(a.published_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  for (const k of ["author", "description", "image_url", "content"]) {
    assert.ok(a[k] === null || typeof a[k] === "string", k);
  }
}

describe("integration", { skip }, () => {
  test("news: a Jefferies Form 4 from sec-insider", async () => {
    const res = await rf.news({ sources: ["sec-insider"], q: '"form 4" jefferies', per_page: 1 });
    assert.equal(res.data.length, 1);
    assert.equal(res.meta.per_page, 1);
    assert.equal(res.meta.page, 1);
    assert.ok(res.meta.total >= 1);
    const a = res.data[0];
    assertArticle(a);
    assert.equal(a.source.id, "sec-insider");
    assert.match(a.title, /Jefferies/);
    assert.match(a.title, /Form 4/);
  });

  test("filings: an 8-K", async () => {
    const res = await rf.filings({ q: '"8-K"', per_page: 1 });
    assert.equal(res.data.length, 1);
    const a = res.data[0];
    assertArticle(a);
    assert.ok(["sec-edgar", "sec-insider"].includes(a.source.id));
    assert.match(a.title, /8-K/);
  });

  test("news with a Date and a list of sources", async () => {
    const from = new Date(Date.now() - 7 * 24 * 3600 * 1000);
    const res = await rf.news({ sources: ["sec-edgar", "sec-insider"], from, per_page: 5 });
    assert.ok(res.data.length > 0);
    for (const a of res.data) {
      assertArticle(a);
      assert.ok(["sec-edgar", "sec-insider"].includes(a.source.id));
      assert.ok(Date.parse(a.published_at) >= from.getTime() - 1000);
    }
  });

  test("headlines", async () => {
    const res = await rf.headlines({ per_page: 3 });
    assert.ok(res.data.length <= 3);
    assert.equal(res.meta.per_page, 3);
    res.data.forEach(assertArticle);
  });

  test("sources: the filings sources", async () => {
    const res = await rf.sources({ category: "filings" });
    assert.ok(!("meta" in res));
    const ids = res.data.map((s) => s.id);
    assert.ok(ids.includes("sec-edgar"));
    assert.ok(ids.includes("sec-insider"));
    for (const s of res.data) assert.equal(s.category, "filings");
  });

  test("iterFilings pages through results", async () => {
    const seen = [];
    for await (const a of rf.iterFilings({ q: '"8-K"', per_page: 2 })) {
      assertArticle(a);
      seen.push(a.url);
      if (seen.length === 5) break;
    }
    assert.equal(seen.length, 5);
  });

  test("an unknown parameter is an InvalidRequestError", async () => {
    const err = await rf.news({ perPage: 1 }).catch((e) => e);
    assert.ok(err instanceof InvalidRequestError);
    assert.equal(err.status, 400);
    assert.equal(err.code, "invalid_parameter");
    assert.match(err.message, /perPage/);
  });

  test("filings rejects category", async () => {
    await assert.rejects(rf.filings({ category: "filings" }), { code: "invalid_parameter" });
  });

  test("a bad key is an AuthenticationError", async () => {
    const bad = new Rawfeed({ apiKey: "nk_not_a_real_key", baseUrl: RAWFEED_BASE_URL });
    const err = await bad.news({ per_page: 1 }).catch((e) => e);
    assert.ok(err instanceof AuthenticationError);
    assert.equal(err.status, 401);
    assert.equal(err.code, "invalid_api_key");
  });

  test("stream: resuming from an old id reports a gap, and aborting ends it", async () => {
    const ac = new AbortController();
    const gaps = [];
    const guard = setTimeout(() => ac.abort(), 15_000);
    try {
      for await (const _ of rf.stream(
        { category: "filings" },
        {
          signal: ac.signal,
          lastEventId: "0-0",
          onGap: (d) => {
            gaps.push(d);
            ac.abort();
          },
        },
      )) {
        // Articles may arrive too; the gap comes first.
      }
    } finally {
      clearTimeout(guard);
    }
    assert.equal(gaps.length, 1);
    assert.equal(gaps[0].code, "events_missed");
    assert.equal(typeof gaps[0].message, "string");
  });

  test("stream: a bad key throws AuthenticationError", async () => {
    const bad = new Rawfeed({ apiKey: "nk_not_a_real_key", baseUrl: RAWFEED_BASE_URL });
    await assert.rejects(async () => {
      for await (const _ of bad.stream()) {
      }
    }, AuthenticationError);
  });

  test("stream: paging parameters are rejected", async () => {
    await assert.rejects(async () => {
      for await (const _ of rf.stream({ page: 1 })) {
      }
    }, InvalidRequestError);
  });
});
