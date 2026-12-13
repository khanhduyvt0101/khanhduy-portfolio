import type { HealthResult } from "./health.ts";

export interface IdentityOptions {
  expected: Record<string, string>;
  /** Pass a version override only for a canary/bridge probe, never for post-promotion smoke. */
  headers?: Record<string, string>;
  timeoutMs?: number;
  intervalMs?: number;
  fetch?: typeof fetch;
}

/** A healthy response is not a release proof. Require every configured identity, even on HTTP 200. */
export async function waitForIdentity(url: string, options: IdentityOptions): Promise<HealthResult> {
  if (!Object.keys(options.expected).length) throw new Error("exact smoke needs at least one expected identity");
  const deadline = performance.now() + (options.timeoutMs ?? 120_000);
  const probe = new URL(url);
  let detail = "identity probe timed out";
  while (performance.now() < deadline) {
    probe.searchParams.set("_kit_probe", crypto.randomUUID());
    try {
      const r = await (options.fetch ?? fetch)(probe, {
        headers: { accept: "application/json", "cache-control": "no-cache", ...options.headers },
        redirect: "manual",
        signal: AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(10_000, deadline - performance.now())))),
      });
      const body = (await r.json().catch(() => null)) as Record<string, unknown> | null;
      const fields = Object.entries(options.expected);
      // Limit diagnostics to identity fields and edge metadata, not arbitrary response bodies.
      const show = (value: unknown) => (typeof value === "string" ? JSON.stringify(value.slice(0, 128)) : "missing");
      detail = `HTTP ${r.status}; ${fields.map(([k, v]) => `${k}=${show(body?.[k])} (want ${show(v)})`).join(", ")}`;
      for (const header of ["cf-ray", "cf-cache-status", "age", "cache-control"]) {
        const value = r.headers.get(header);
        if (value) detail += `; ${header}=${value}`;
      }
      if (r.ok && body?.ok !== false && fields.every(([key, value]) => body?.[key] === value))
        return { ok: true, detail };
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    }
    const remaining = deadline - performance.now();
    if (remaining > 0) await Bun.sleep(Math.min(options.intervalMs ?? 2000, remaining));
  }
  return { ok: false, detail };
}
