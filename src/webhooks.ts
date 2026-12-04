/**
 * Webhook signature verification, to the Standard Webhooks spec (v1).
 * Uses WebCrypto, so it runs on Node 20+, Deno, Bun and edge runtimes.
 */

/** Headers as a Headers object or a plain/Node-style object (any case, string or string[] values). */
export type WebhookHeaders =
  | Headers
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>;

export interface VerifyWebhookOptions {
  /** Largest allowed difference, in seconds, between now and webhook-timestamp. Default 300. */
  tolerance?: number;
}

interface SubtleLike {
  importKey(
    format: "raw",
    keyData: Uint8Array,
    algorithm: { name: string; hash: string },
    extractable: boolean,
    usages: string[],
  ): Promise<unknown>;
  verify(algorithm: string, key: unknown, signature: Uint8Array, data: Uint8Array): Promise<boolean>;
}

async function subtle(): Promise<SubtleLike> {
  const c = (globalThis as { crypto?: { subtle?: SubtleLike } }).crypto;
  if (c && c.subtle) return c.subtle;
  // Older Node versions have WebCrypto only on node:crypto unless started with --experimental-global-webcrypto.
  try {
    const spec = "node:crypto";
    const mod = (await import(spec)) as { webcrypto?: { subtle?: SubtleLike } };
    if (mod.webcrypto && mod.webcrypto.subtle) return mod.webcrypto.subtle;
  } catch {
    // Not Node.
  }
  throw new Error("verifyWebhook needs WebCrypto (globalThis.crypto.subtle).");
}

function header(headers: WebhookHeaders, name: string): string | undefined {
  if (typeof (headers as { get?: unknown }).get === "function") {
    const v = (headers as { get(name: string): string | null }).get(name);
    return v ?? undefined;
  }
  const record = headers as Record<string, string | string[] | undefined>;
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() !== name) continue;
    const v = record[key];
    if (Array.isArray(v)) return v.join(" ");
    return v ?? undefined;
  }
  return undefined;
}

function base64ToBytes(b64: string): Uint8Array | undefined {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return undefined;
  }
}

function toBytes(body: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  throw new TypeError(
    "verifyWebhook needs the raw request body as a string, Uint8Array or ArrayBuffer, exactly as received (not parsed JSON).",
  );
}

/**
 * Checks that a webhook request was signed with your endpoint's secret and
 * is recent. Pass the raw body, exactly as received: re-serialised JSON won't
 * match. Resolves to `true` only when a `v1` signature matches and
 * webhook-timestamp is within `tolerance` seconds of now.
 *
 * @param secret The `whsec_…` secret shown when the webhook was created.
 * @param headers The request headers (webhook-id, webhook-timestamp, webhook-signature).
 * @param body The raw request body.
 */
export async function verifyWebhook(
  secret: string,
  headers: WebhookHeaders,
  body: string | Uint8Array | ArrayBuffer,
  options: VerifyWebhookOptions = {},
): Promise<boolean> {
  const tolerance = options.tolerance ?? 300;
  const bytes = toBytes(body);

  const id = header(headers, "webhook-id");
  const timestamp = header(headers, "webhook-timestamp");
  const signatures = header(headers, "webhook-signature");
  if (!id || !timestamp || !signatures) return false;

  if (!/^\d+$/.test(timestamp.trim())) return false;
  const ts = Number(timestamp.trim());
  const now = Math.floor(Date.now() / 1000);
  if (!(Math.abs(now - ts) <= tolerance)) return false;

  const key = base64ToBytes(secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret);
  if (!key || key.length === 0) throw new TypeError("The webhook secret isn't valid base64 after whsec_.");

  const prefix = new TextEncoder().encode(`${id}.${timestamp}.`);
  const signed = new Uint8Array(prefix.length + bytes.length);
  signed.set(prefix, 0);
  signed.set(bytes, prefix.length);

  const s = await subtle();
  const hmacKey = await s.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);

  let ok = false;
  for (const candidate of signatures.split(" ")) {
    const comma = candidate.indexOf(",");
    if (comma === -1 || candidate.slice(0, comma) !== "v1") continue;
    const mac = base64ToBytes(candidate.slice(comma + 1));
    if (!mac || mac.length !== 32) continue;
    // HMAC verify compares in constant time.
    if (await s.verify("HMAC", hmacKey, mac, signed)) ok = true;
  }
  return ok;
}
