// Test helpers: a scripted fetch that records every call.

export function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

export function apiError(status, code, message = code, headers = {}) {
  return json(status, { error: { code, message } }, headers);
}

export function page(data, meta) {
  return json(200, { data, meta });
}

export function article(n, extra = {}) {
  return {
    source: { id: "sec-edgar", name: "SEC EDGAR filings" },
    author: `Company ${n}`,
    title: `Title ${n}`,
    description: null,
    url: `https://example.com/${n}`,
    image_url: null,
    published_at: "2026-11-27T22:27:09Z",
    content: null,
    ...extra,
  };
}

/**
 * An event-stream response. `chunks` are strings sent in order; with
 * `hang: true` the stream stays open after them until the request is aborted.
 */
export function sse(chunks, { hang = false, signal, onCancel } = {}) {
  const enc = new TextEncoder();
  let controllerRef;
  const body = new ReadableStream({
    start(controller) {
      controllerRef = controller;
      for (const c of chunks) controller.enqueue(enc.encode(c));
      if (!hang) controller.close();
    },
    cancel() {
      onCancel?.();
    },
  });
  if (signal) {
    signal.addEventListener("abort", () => {
      try {
        controllerRef.error(signal.reason ?? new Error("aborted"));
      } catch {}
      onCancel?.();
    });
  }
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

/**
 * A fetch mock. Each handler is a Response, an Error to throw, or a function
 * (url, init, callIndex) returning either. Calls are recorded.
 */
export function mockFetch(...handlers) {
  const calls = [];
  const fn = async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    calls.push({ url, headers, init, at: Date.now() });
    const h = handlers[Math.min(calls.length - 1, handlers.length - 1)];
    if (typeof h === "function") {
      const result = await h(url, init, calls.length - 1);
      if (result instanceof Error) throw result;
      return result;
    }
    if (h instanceof Error) throw h;
    // A fixed Response may be served more than once, so hand out copies.
    if (h instanceof Response) return h.clone();
    throw new Error("mockFetch: no response");
  };
  fn.calls = calls;
  return fn;
}

/** The query string of a call as a plain object. */
export function query(call) {
  return Object.fromEntries(call.url.searchParams.entries());
}
