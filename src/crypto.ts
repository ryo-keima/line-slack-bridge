const encoder = new TextEncoder();

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/** HMAC-SHA256 via Web Crypto. `key` may be raw bytes or a UTF-8 string. */
export async function hmacSha256(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const keyBytes = typeof key === "string" ? encoder.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data));
  return new Uint8Array(sig);
}

/** Constant-time string comparison (does not short-circuit on the first mismatch). */
export function timingSafeEqual(a: string, b: string): boolean {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  const len = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < len; i++) {
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  }
  return diff === 0;
}

/**
 * LINE webhook signature (x-line-signature):
 * base64(HMAC-SHA256(key = channel secret, data = raw request body)).
 */
export async function verifyLineSignature(
  rawBody: string,
  signature: string | null,
  channelSecret: string,
): Promise<boolean> {
  if (!signature || !channelSecret) return false;
  const mac = await hmacSha256(channelSecret, rawBody);
  return timingSafeEqual(bytesToBase64(mac), signature);
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

/** Maximum accepted clock skew for Slack request timestamps (seconds). */
export const SLACK_MAX_AGE_SEC = 300;

/**
 * Slack signature: "v0=" + hex(HMAC-SHA256(key = signing secret, data = "v0:{timestamp}:{body}")).
 * Rejects timestamps more than 5 minutes away from now (replay protection).
 */
export async function verifySlackSignature(
  rawBody: string,
  timestamp: string | null,
  signature: string | null,
  signingSecret: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (!timestamp || !signature || !signingSecret) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - ts) > SLACK_MAX_AGE_SEC) return false;
  const mac = await hmacSha256(signingSecret, `v0:${timestamp}:${rawBody}`);
  return timingSafeEqual(`v0=${bytesToHex(mac)}`, signature);
}

/** Deterministic v4-shaped UUID derived from SHA-256 of `input` (used as X-Line-Retry-Key). */
export async function uuidFromString(input: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(input)));
  const b = digest.slice(0, 16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = bytesToHex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
