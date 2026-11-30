# Changelog

## 0.1.0 (2026-11-29)

First release.

- `Rawfeed` client: `news`, `headlines`, `filings` and `sources`, with typed parameters and results.
- Paging iterators `iterNews`, `iterHeadlines` and `iterFilings`, up to the API's 10,000-result limit.
- `stream()`: the live stream over server-sent events, reconnecting and resuming with Last-Event-ID; `onGap` for missed events.
- `verifyWebhook()`: Standard Webhooks v1 signature check with WebCrypto.
- Errors: `RawfeedError` and `AuthenticationError`, `InvalidRequestError`, `RateLimitError`, `APIError`, `APIConnectionError`.
- Retries for `rate_limited`, 5xx and network errors, honouring Retry-After.
- ESM and CommonJS builds with type declarations; no runtime dependencies.
