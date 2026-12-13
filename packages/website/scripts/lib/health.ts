/**
 * Health checks for the deploy scripts: `@kit/rollout`'s check (2xx = healthy; `version` and `release` compared
 * when the body has them) over DNS-over-HTTPS by default, plus the DNS and certificate wait of a new custom domain.
 */
import { checkHealth as check, type HealthOptions, type HealthResult, waitForHealth as wait } from "@kit/rollout";
import { dohFetch, resolveDoh } from "./resolve.ts";

export { type HealthOptions, versionOverride } from "@kit/rollout";

/** Defaults to `dohFetch`: the deploy machine's resolver may hold a cached NXDOMAIN for a new host. */
const viaDoh = (options: HealthOptions): HealthOptions => ({ fetch: dohFetch as typeof fetch, ...options });

export const checkHealth = (url: string, options: HealthOptions = {}): Promise<HealthResult> =>
  check(url, viaDoh(options));

export const waitForHealth = (url: string, options: HealthOptions = {}) => wait(url, viaDoh(options));

/**
 * Polls a public DNS-over-HTTPS resolver until the host of `url` has an address. A first deploy creates the DNS
 * record; asking the deploy machine's own resolver before it exists caches the NXDOMAIN for the zone's negative
 * TTL (30 min on Cloudflare zones), and every later health check fails with ENOTFOUND.
 */
export async function waitForDns(url: string, timeoutMs = 300_000): Promise<boolean> {
  const host = new URL(url).hostname;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if ((await resolveDoh(host)).length) return true;
    } catch {
      // resolver unreachable: retry until the deadline
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

/**
 * Waits until the host of `url` resolves (DNS-over-HTTPS) and answers over TLS with any HTTP status. A custom domain
 * attached by this deploy gets its DNS record at once but its edge certificate minutes later (a host two levels
 * below the zone gets its own certificate): a health check started before that fails with a TLS handshake error.
 */
export async function waitForEdge(url: string, timeoutMs = 600_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  if (!(await waitForDns(url, timeoutMs))) return false;
  for (;;) {
    try {
      await dohFetch(url, { signal: AbortSignal.timeout(10_000), redirect: "manual" });
      return true;
    } catch {
      // no certificate yet (handshake failure) or a transient error: retry until the deadline
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

/**
 * Release (git sha) a host serves now, from its unpinned health body's `release` field; undefined when it does not
 * answer or reports none (the release plan then deploys that Worker, to be safe).
 */
export async function deployedRelease(url: string): Promise<string | undefined> {
  try {
    const response = await dohFetch(url, {
      signal: AbortSignal.timeout(10_000),
      headers: { "cache-control": "no-cache" },
    });
    if (!response.ok) return undefined;
    const body = (await response.json().catch(() => null)) as { release?: unknown } | null;
    return typeof body?.release === "string" && /^[0-9a-f]{7,40}$/.test(body.release) ? body.release : undefined;
  } catch {
    return undefined;
  }
}
