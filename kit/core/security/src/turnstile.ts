// Validate a challenge against the expected site and action.
import { TURNSTILE_ORIGIN } from "./headers.ts";

/** Fail closed on missing credentials, mismatches and transport errors. */
export async function verifyTurnstile(
  token: string | null | undefined,
  opts: {
    secret: string | undefined;
    hostname: string;
    action?: string;
    ip?: string;
    timeoutMs?: number;
    fetch?: typeof fetch;
  },
): Promise<boolean> {
  const { secret, hostname, action, ip, timeoutMs = 5000 } = opts;
  if (!secret || !token || !hostname) return false;
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (ip) body.set("remoteip", ip);
    const response = await (opts.fetch ?? fetch)(`${TURNSTILE_ORIGIN}/turnstile/v0/siteverify`, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    if (!response.ok) return false;
    const data = (await response.json()) as Record<string, unknown>;
    return data.success === true && data.hostname === hostname && (action === undefined || action === data.action);
  } catch {
    return false;
  }
}
