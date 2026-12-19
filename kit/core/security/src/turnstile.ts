// Validate a challenge against the expected site and action.
import { TURNSTILE_ORIGIN } from "./headers.ts";

/** Cloudflare's documented always-pass test secret and dummy token (smoke path only: it still calls siteverify). */
const TEST_SECRET = "1x0000000000000000000000000000000AA";
const TEST_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";
/** A smoke token is good for at most this long after it was made (the release smoke signs one per flow). */
const SMOKE_MAX_MS = 15 * 60_000;

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * A post-release smoke token (`kit release` smoke, release-contract.md rule 9): `kit-smoke.<expiry ms>.<hex
 * HMAC-SHA256(smokeKey, "kit-smoke.<expiry>")>`, unexpired and at most 15 minutes ahead. Constant-time compare.
 */
export async function validSmokeToken(token: string, smokeKey: string, now = Date.now()): Promise<boolean> {
  const m = /^kit-smoke\.(\d{13})\.([0-9a-f]{64})$/.exec(token);
  if (!m || !smokeKey) return false;
  const exp = Number(m[1]);
  if (!(exp > now && exp <= now + SMOKE_MAX_MS)) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(smokeKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const want = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`kit-smoke.${m[1]}`)));
  const got = m[2] as string;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

/**
 * Fail closed on missing credentials, mismatches and transport errors. `smokeKey` (the product's `KIT_SMOKE_KEY`
 * secret; unset = off): a valid token of the post-release smoke goes through the same siteverify call with
 * Cloudflare's test secret, so the transport is still proven; only the bot check, which a server's headless browser
 * cannot pass, is left out. Any other `kit-smoke.` token fails.
 */
export async function verifyTurnstile(
  token: string | null | undefined,
  opts: {
    secret: string | undefined;
    hostname: string;
    action?: string;
    ip?: string;
    timeoutMs?: number;
    fetch?: typeof fetch;
    smokeKey?: string;
  },
): Promise<boolean> {
  const { secret, hostname, action, ip, timeoutMs = 5000 } = opts;
  if (!secret || !token || !hostname) return false;
  const smoke = token.startsWith("kit-smoke.");
  if (smoke && !(opts.smokeKey && (await validSmokeToken(token, opts.smokeKey)))) return false;
  try {
    const body = new URLSearchParams(
      smoke ? { secret: TEST_SECRET, response: TEST_TOKEN } : { secret, response: token },
    );
    if (ip && !smoke) body.set("remoteip", ip);
    const response = await (opts.fetch ?? fetch)(`${TURNSTILE_ORIGIN}/turnstile/v0/siteverify`, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(timeoutMs),
      // "manual", not "error": Workers refuse "error" without the fetch_redirect_error flag (the call threw and every
      // token failed). A redirect is not ok, so it is refused below all the same.
      redirect: "manual",
    });
    if (!response.ok) return false;
    const data = (await response.json()) as Record<string, unknown>;
    // the test secret answers for no real site: the smoke path checks success only
    if (smoke) return data.success === true;
    return data.success === true && data.hostname === hostname && (action === undefined || action === data.action);
  } catch {
    return false;
  }
}
