import { test, describe, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { verifyWebhook } from "../../dist/esm/index.js";

const { verifyWebhook: verifyWebhookCjs } = createRequire(import.meta.url)("../../dist/cjs/index.js");

// The Standard Webhooks test vector.
const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const ID = "msg_p5jXN8AQM9LWM0D4loKWxJek";
const TS = "1614265330";
const BODY = '{"test": 2432232314}';
const SIG = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";

const headers = (sig = SIG, extra = {}) => ({
  "webhook-id": ID,
  "webhook-timestamp": TS,
  "webhook-signature": sig,
  ...extra,
});

function sign(secret, id, ts, body) {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return "v1," + createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
}

describe("verifyWebhook", () => {
  beforeEach(() => mock.timers.enable({ apis: ["Date"], now: Number(TS) * 1000 }));
  afterEach(() => mock.timers.reset());

  test("accepts the Standard Webhooks test vector", async () => {
    assert.equal(await verifyWebhook(SECRET, headers(), BODY), true);
  });

  test("accepts a Headers object and any header case", async () => {
    assert.equal(await verifyWebhook(SECRET, new Headers(headers()), BODY), true);
    const upper = { "Webhook-Id": ID, "WEBHOOK-TIMESTAMP": TS, "Webhook-Signature": SIG };
    assert.equal(await verifyWebhook(SECRET, upper, BODY), true);
  });

  test("accepts the body as Uint8Array or ArrayBuffer", async () => {
    const bytes = new TextEncoder().encode(BODY);
    assert.equal(await verifyWebhook(SECRET, headers(), bytes), true);
    assert.equal(await verifyWebhook(SECRET, headers(), Buffer.from(BODY)), true);
    assert.equal(await verifyWebhook(SECRET, headers(), bytes.buffer), true);
  });

  test("accepts when any of several space-separated signatures matches", async () => {
    const sigs = `v1,Ceo5qEr07ixe2NLpvHk3FH9bwy/WavXrAFQ/9tdO6mc= v2,whatever ${SIG}`;
    assert.equal(await verifyWebhook(SECRET, headers(sigs), BODY), true);
  });

  test("rejects a tampered body, a wrong secret, a wrong id and a bad signature", async () => {
    assert.equal(await verifyWebhook(SECRET, headers(), '{"test": 2432232315}'), false);
    assert.equal(await verifyWebhook("whsec_" + Buffer.from("another key").toString("base64"), headers(), BODY), false);
    assert.equal(await verifyWebhook(SECRET, headers(SIG, { "webhook-id": "msg_other" }), BODY), false);
    assert.equal(await verifyWebhook(SECRET, headers("v1,Ceo5qEr07ixe2NLpvHk3FH9bwy/WavXrAFQ/9tdO6mc="), BODY), false);
    assert.equal(await verifyWebhook(SECRET, headers("v1,not base64!!"), BODY), false);
    assert.equal(await verifyWebhook(SECRET, headers("v2," + SIG.slice(3)), BODY), false);
    assert.equal(await verifyWebhook(SECRET, headers(SIG.slice(3)), BODY), false);
  });

  test("rejects missing headers", async () => {
    for (const name of ["webhook-id", "webhook-timestamp", "webhook-signature"]) {
      const h = headers();
      delete h[name];
      assert.equal(await verifyWebhook(SECRET, h, BODY), false, name);
    }
  });

  test("rejects a stale or future timestamp outside the tolerance", async () => {
    for (const ts of [Number(TS) - 301, Number(TS) + 301]) {
      const h = { "webhook-id": ID, "webhook-timestamp": String(ts), "webhook-signature": sign(SECRET, ID, ts, BODY) };
      assert.equal(await verifyWebhook(SECRET, h, BODY), false, String(ts));
    }
    // Within the default 300 s it passes, and the tolerance can be raised.
    const ts = Number(TS) - 299;
    const h = { "webhook-id": ID, "webhook-timestamp": String(ts), "webhook-signature": sign(SECRET, ID, ts, BODY) };
    assert.equal(await verifyWebhook(SECRET, h, BODY), true);
    const old = Number(TS) - 1000;
    const h2 = { "webhook-id": ID, "webhook-timestamp": String(old), "webhook-signature": sign(SECRET, ID, old, BODY) };
    assert.equal(await verifyWebhook(SECRET, h2, BODY), false);
    assert.equal(await verifyWebhook(SECRET, h2, BODY, { tolerance: 1200 }), true);
  });

  test("rejects a non-numeric timestamp", async () => {
    for (const ts of ["abc", "", "1614265330.5", "-1614265330", "1e9"]) {
      const h = { "webhook-id": ID, "webhook-timestamp": ts, "webhook-signature": sign(SECRET, ID, ts, BODY) };
      assert.equal(await verifyWebhook(SECRET, h, BODY), false, JSON.stringify(ts));
    }
  });

  test("the test vector fails at the real current time (too old)", async () => {
    mock.timers.reset();
    assert.equal(await verifyWebhook(SECRET, headers(), BODY), false);
  });

  test("works without globalThis.crypto (falls back to node:crypto webcrypto)", async () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true, writable: true });
    try {
      assert.equal(globalThis.crypto, undefined);
      assert.equal(await verifyWebhook(SECRET, headers(), BODY), true);
      assert.equal(await verifyWebhookCjs(SECRET, headers(), BODY), true);
      assert.equal(await verifyWebhook(SECRET, headers(), BODY + " "), false);
    } finally {
      Object.defineProperty(globalThis, "crypto", desc);
    }
    assert.ok(globalThis.crypto.subtle);
  });

  test("the CommonJS build verifies the test vector", async () => {
    assert.equal(await verifyWebhookCjs(SECRET, headers(), BODY), true);
  });

  test("a parsed body is a TypeError", async () => {
    await assert.rejects(verifyWebhook(SECRET, headers(), JSON.parse(BODY)), TypeError);
  });
});
