/**
 * Health check of one deployment, polled instead of sleeping. Healthy = a 2xx answer. A JSON body is optional:
 * `ok: false` fails the check. An expected release requires an exact match, even on HTTP 200. An expected
 * version is compared if reported. Recommended body (what the kit's web template answers):
 * `{ "ok": true, "version": "<host version id>", "release": "<git sha>", "checks": { "db": true } }`.
 * Without `version` the check still works: the version override header already routes the request to the pinned
 * version, the body just cannot prove it.
 */

export interface HealthOptions {
  /** Version id that must answer. Sent as a version override so a 10% canary is reached every time. */
  version?: string;
  /** Worker name for the version override header. */
  worker?: string;
  /** Exact release SHA the deployment must report; a missing field fails. */
  release?: string;
  timeoutMs?: number;
  intervalMs?: number;
  fetch?: typeof fetch;
}

export interface HealthResult {
  ok: boolean;
  detail: string;
  /**
   * Set when a request pinned to `version` was answered by this other version: the host has not applied the pin at
   * that location yet (a traffic split propagates location by location). Not a verdict on the pinned version.
   */
  otherVersion?: string;
}

/** Header that pins a request to one version of a Worker in the current deployment. */
export const versionOverride = (worker: string, version: string): Record<string, string> => ({
  "Cloudflare-Workers-Version-Overrides": `${worker}="${version}"`,
});

const field = (body: unknown, key: string): unknown =>
  body && typeof body === "object" ? (body as Record<string, unknown>)[key] : undefined;

export async function checkHealth(url: string, options: HealthOptions = {}): Promise<HealthResult> {
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "kit-rollout" };
  if (options.version && options.worker) Object.assign(headers, versionOverride(options.worker, options.version));
  try {
    const response = await (options.fetch ?? fetch)(url, { headers, signal: AbortSignal.timeout(10_000) });
    const body: unknown = await response.json().catch(() => null);
    if (response.status < 200 || response.status > 299) return { ok: false, detail: `status ${response.status}` };
    if (field(body, "ok") === false)
      return { ok: false, detail: `unhealthy: ${JSON.stringify(field(body, "checks") ?? body)}` };
    const version = field(body, "version");
    if (options.version && typeof version === "string" && version && version !== options.version)
      return { ok: false, detail: `version ${version} answered (expected ${options.version})`, otherVersion: version };
    const release = field(body, "release");
    if (options.release && release !== options.release) {
      const detail = `release ${typeof release === "string" ? release : "missing"} (expected ${options.release})`;
      // A pinned probe whose body names no version cannot tell "the pin has not reached this location yet" from "the
      // new version reports the wrong release": another release string answering a pinned request is treated as the
      // other version answering, so the bounded pinned retry asks again before rolling back (a release that keeps
      // reporting the wrong string still fails after the retries).
      return options.version && !version && typeof release === "string" && release
        ? { ok: false, detail, otherVersion: `release ${release}` }
        : { ok: false, detail };
    }
    const proof = typeof version === "string" && version ? `version ${version}` : "no version field";
    return {
      ok: true,
      detail: `status ${response.status}, ${proof}${typeof release === "string" && release ? `, release ${release}` : ""}`,
    };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

/** Resolves as soon as the health check passes; fails after `timeoutMs` (default 120 s) with the last reason. */
export async function waitForHealth(
  url: string,
  options: HealthOptions = {},
): Promise<HealthResult & { waitedMs: number }> {
  const started = Date.now();
  const deadline = started + (options.timeoutMs ?? 120_000);
  let last: HealthResult = { ok: false, detail: "not checked" };
  for (;;) {
    last = await checkHealth(url, options);
    if (last.ok || Date.now() >= deadline) return { ...last, waitedMs: Date.now() - started };
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 2000));
  }
}
