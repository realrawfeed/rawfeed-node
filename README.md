# rawfeed

The official TypeScript and JavaScript client for the [Rawfeed API](https://rawfeed.dev/): market news and SEC EDGAR filings, with search, paging, a live stream over server-sent events and webhook signature verification.

- No runtime dependencies. Uses the global `fetch`, so it runs on Node 20+, Deno and Bun.
- ESM and CommonJS builds, with TypeScript types.
- Retries rate-limited (429 `rate_limited`), 5xx and network failures, honouring `Retry-After`.

**Use it on your server.** An API key in browser code can be read by anyone who loads the page. Call the API from your backend and pass the results on.

## Install

```sh
npm install rawfeed
```

## Quick start

Create a key in the app under API keys (it starts with `nk_`) and put it in the `RAWFEED_API_KEY` environment variable.

```js
import { Rawfeed } from "rawfeed";

const rf = new Rawfeed(); // reads RAWFEED_API_KEY

const { data, meta } = await rf.headlines({ country: "us", category: "business", per_page: 5 });
for (const a of data) {
  console.log(a.published_at, a.source.name, a.title, a.url);
}
console.log(meta.total, "matching");
```

CommonJS:

```js
const { Rawfeed } = require("rawfeed");
```

Options:

```js
new Rawfeed({
  apiKey: "nk_…",                              // default: process.env.RAWFEED_API_KEY
  baseUrl: "https://api.rawfeed.io",   // the default
  timeout: 30_000,                             // ms per attempt; for streams, connecting only
  maxRetries: 2,                               // retries after the first attempt
});
```

## Methods

| Method | Endpoint | Returns |
| --- | --- | --- |
| `news(params)` | `GET /v1/news` | `Page<Article>` |
| `headlines(params)` | `GET /v1/news/headlines` | `Page<Article>` |
| `filings(params)` | `GET /v1/news/filings` | `Page<Article>` |
| `sources(params)` | `GET /v1/news/sources` | `{ data: Source[] }` |
| `iterNews(params)`, `iterHeadlines(params)`, `iterFilings(params)` | the same, every page | async iterator of `Article` |
| `stream(params, options)` | `GET /v1/news/stream` | async iterator of `{ id, article }` |
| `verifyWebhook(secret, headers, body, options)` | | `Promise<boolean>` |

Parameters use the API's own snake_case names: `q`, `search_in`, `sources`, `domains`, `exclude_domains`, `language`, `category`, `country`, `from`, `to`, `sort`, `page`, `per_page`. Each method's type lists only the parameters its endpoint accepts; the API rejects any other with `400 invalid_parameter`.

- List parameters (`search_in`, `sources`, `domains`, `exclude_domains`) take an array or a comma-separated string.
- `from` and `to` take a `Date` (sent as UTC ISO 8601) or a string such as `"2026-11-21"`.
- `undefined` values are left out.

The request and iterator methods also take `{ signal }` as a last argument, to cancel them.

## Search

```js
const res = await rf.news({
  sources: ["sec-insider"],
  q: '"form 4" jefferies',
  per_page: 1,
});
console.log(res.data[0].title);
// Jefferies Financial Group Inc.: insider transaction by HANDLER RICHARD B (Form 4)
```

`q` understands the [search syntax](https://rawfeed.dev/#search): `"exact phrase"`, `AND`, `OR`, `NOT`, `-word` and parentheses.

## SEC filings

`filings()` searches the `sec-edgar` and `sec-insider` sources. Titles name the form, so filter by form with `q`:

```js
// 8-K current reports from the last week
const res = await rf.filings({
  q: '"8-K"',
  from: new Date(Date.now() - 7 * 86_400_000),
  per_page: 10,
});
for (const f of res.data) {
  console.log(f.published_at, f.author, f.title, f.url); // url: the filing's index page on sec.gov
}

// Insider trades (Form 4) at one company
await rf.filings({ sources: ["sec-insider"], q: '"form 4" nvidia' });
```

## Paging

`iterNews`, `iterHeadlines` and `iterFilings` request page after page and yield one article at a time. They stop at the last page, or where `page × per_page` would pass the API's limit of 10,000 results; for more, narrow the search with `from` and `to`.

```js
for await (const filing of rf.iterFilings({ q: '"8-K"', per_page: 100 })) {
  console.log(filing.title);
}
```

New articles arrive at the top while you page, which can shift later pages by a few items. Set `to` to a fixed time to page through a stable set.

## Live stream

`stream()` opens the server-sent events stream and yields each new article as `{ id, article }`. It takes the search filters (`q`, `search_in`, `sources`, `domains`, `exclude_domains`, `language`, `category`, `country`).

```js
const controller = new AbortController();

for await (const { id, article } of rf.stream(
  { category: "filings" },
  {
    signal: controller.signal,
    onGap: (gap) => console.warn("missed some events; backfill with news()", gap.message),
  },
)) {
  console.log(id, article.title);
}
```

- If the connection drops, goes quiet (no data or ping for `idleTimeout` ms, default 45,000), or the server sends a `close` event it can recover from (for example `slow_consumer` or `service_unavailable`), the client reconnects and resumes after the last event id it saw.
- A `close` with `api_key_disabled` (or another error that reconnecting can't fix) is thrown as an error.
- To resume in a new process, save `id` and pass it back as `{ lastEventId }`. If some events since then are no longer available, `onGap` is called; backfill those with `news()`.
- Aborting `signal`, or `break`ing out of the loop, closes the connection and frees the stream slot. Aborting ends the loop without an error.
- If the first connection fails, it's retried like a request (up to `maxRetries`), so a wrong key or URL fails quickly. Once connected, `maxReconnects` limits failed reconnection attempts in a row (default: no limit).

Each open stream uses one of your plan's stream slots. Streams carry new articles only; use `news()` for history.

## Webhook verification

Webhooks sent to your own endpoint are signed to the [Standard Webhooks](https://www.standardwebhooks.com) spec with the `whsec_…` secret shown when you create the webhook. `verifyWebhook` checks the signature and that the timestamp is within 5 minutes. Pass the raw body exactly as received: parsed and re-serialised JSON won't match.

```js
import express from "express";
import { verifyWebhook } from "rawfeed";

const app = express();

app.post("/hooks/rawfeed", express.raw({ type: "application/json" }), async (req, res) => {
  const ok = await verifyWebhook(process.env.RAWFEED_WEBHOOK_SECRET, req.headers, req.body);
  if (!ok) return res.sendStatus(400);

  const message = JSON.parse(req.body.toString("utf8"));
  // message.type is "news.published" (or "webhook.test" from the Send test button)
  for (const article of message.data.articles) console.log(article.title);
  res.sendStatus(204);
});
```

With the Fetch API (Deno, Bun, edge runtimes):

```js
const body = await request.text();
if (!(await verifyWebhook(secret, request.headers, body))) {
  return new Response("bad signature", { status: 400 });
}
```

`headers` may be a `Headers` object or a plain object in any case. `body` may be a string, `Uint8Array`/`Buffer` or `ArrayBuffer`. Options: `{ tolerance }` in seconds (default 300). It uses WebCrypto and doesn't need an API key. `webhook-id` stays the same when a batch is retried, so you can use it to drop duplicates.

## Errors

Failed calls throw a `RawfeedError` with `status` (HTTP status, or `undefined` when no response arrived), `code` (the API's error code) and `message`:

| Class | When |
| --- | --- |
| `AuthenticationError` | 401 `missing_api_key`, `invalid_api_key`, `api_key_disabled`; 403 |
| `InvalidRequestError` | 400 `invalid_parameter`, 404, 405 |
| `RateLimitError` | 429 `rate_limited`, `daily_quota_exceeded`, `too_many_streams`; `retryAfter` holds Retry-After in seconds |
| `APIError` | 5xx, or another unexpected response |
| `APIConnectionError` | network failure (`code` `connection_error`) or timeout (`code` `timeout`) |

```js
import { RateLimitError, InvalidRequestError } from "rawfeed";

try {
  await rf.news({ q: "(unbalanced" });
} catch (err) {
  if (err instanceof InvalidRequestError) console.error(err.code, err.message);
  else if (err instanceof RateLimitError) console.error("rate limited; retry after", err.retryAfter);
  else throw err;
}
```

Retries: `rate_limited`, 5xx and network errors are retried up to `maxRetries` times, waiting `Retry-After` seconds when the API sends it (up to 60) and otherwise backing off from 0.5 s. `daily_quota_exceeded` and `too_many_streams` aren't retried. Cancelling with `signal` throws the abort reason as is.

## Development

```sh
npm install
npm test                    # build, then unit tests (node:test, mocked fetch)
RAWFEED_API_KEY=nk_… RAWFEED_BASE_URL=https://api.rawfeed.io npm run test:integration
npm run smoke               # pack, install the tarball, load the ESM and CJS builds, check types
```

## Licence

MIT. See [LICENSE](LICENSE).
