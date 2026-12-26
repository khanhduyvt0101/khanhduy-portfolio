// Verify signatures against unmodified request bytes.
type Raw = string | Uint8Array;
const encode = (s: string) => new TextEncoder().encode(s);
function message(prefix: string, raw: Raw) {
  const head = encode(prefix);
  const bytes = typeof raw === "string" ? encode(raw) : raw;
  const data = new Uint8Array(head.length + bytes.length);
  data.set(head);
  data.set(bytes, head.length);
  return data;
}

// Node 24 has Web Crypto and atob/btoa, but not the newer typed-array codecs.
function fromHex(value: string) {
  if (value.length % 2 !== 0 || /[^0-9a-f]/i.test(value)) throw new SyntaxError("Invalid hex");
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(value.slice(2 * i, 2 * i + 2), 16);
  return bytes;
}

/** Compare every code unit without an early mismatch exit. */
export function timingSafeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Check the bot secret header. */
export async function verifyTelegram(expectedSecret?: string, headerValue?: string | null) {
  return !!expectedSecret && !!headerValue && timingSafeEqual(expectedSecret, headerValue);
}

/** Verify the signed interaction timestamp (fresh: a replayed old interaction fails) and body. Clock in ms. */
export async function verifyDiscord(
  key: string,
  signature: string,
  timestamp: string,
  raw: Raw,
  { toleranceS = 300, now = Date.now }: { toleranceS?: number; now?: () => number } = {},
) {
  if (!key || !signature || !/^\d+$/.test(timestamp)) return false;
  if (!(Math.abs(Math.floor(now() / 1000) - Number(timestamp)) <= toleranceS)) return false;
  try {
    const publicKey = await crypto.subtle.importKey("raw", fromHex(key), "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", publicKey, fromHex(signature), message(timestamp, raw));
  } catch {
    return false;
  }
}

async function mac(secret: Uint8Array<ArrayBuffer>, prefix: string, raw: Raw) {
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("raw", secret, algorithm, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, message(prefix, raw)));
  return btoa(String.fromCharCode(...digest));
}

/** Compare the base64 body MAC. */
export async function verifyShopify(secret: string | undefined, header: string | null, raw: Raw) {
  return !!secret && !!header && timingSafeEqual(await mac(encode(secret), "", raw), header);
}

/** Verify a fresh v1 signature. The clock returns milliseconds. */
export async function verifyStandardWebhook(
  secret: string | undefined,
  { id, timestamp, signature }: { id: string; timestamp: string; signature: string },
  raw: Raw,
  { toleranceS = 300, now = Date.now }: { toleranceS?: number; now?: () => number } = {},
) {
  if (!secret?.startsWith("whsec_") || !id || !signature || !/^\d+$/.test(timestamp)) return false;
  if (!(Math.abs(Math.floor(now() / 1000) - Number(timestamp)) <= toleranceS)) return false;
  try {
    const bytes = Uint8Array.from(atob(secret.slice(6)), (byte) => byte.charCodeAt(0));
    if (!bytes.length) return false;
    const expected = await mac(bytes, `${id}.${timestamp}.`, raw);
    return signature.split(" ").some((s) => timingSafeEqual(s, `v1,${expected}`));
  } catch {
    return false;
  }
}
