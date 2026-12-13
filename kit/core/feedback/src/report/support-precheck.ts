/**
 * Zero-token precheck of the `support` autopilot job (`docs/standards/support.md`, skill `kit-support`): asks the
 * feedback service's admin API whether a real user's report or support thread is waiting, so the job starts an
 * agent session only when there is something to handle.
 *
 *   bun kit/core/feedback/src/report/support-precheck.ts
 *
 * Exit 0 = work waiting (run the job), 1 = nothing to do (the runner ends silently), 2 = cannot tell (not
 * configured or the service failed: reported as a failed run, never read as "nothing").
 * Environment: `FEEDBACKCTL_URL`, `FEEDBACKCTL_TOKEN` (the admin token; the same names as `feedbackctl`),
 * `FEEDBACK_APP_ID`; optional `SUPPORT_PRECHECK_STATUS` (comma list, default `new`).
 */

export type PrecheckResult = { code: 0 | 1 | 2; line: string };

export async function supportPrecheck(
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
): Promise<PrecheckResult> {
  const base = env.FEEDBACKCTL_URL?.replace(/\/+$/, "");
  const token = env.FEEDBACKCTL_TOKEN;
  const app = env.FEEDBACK_APP_ID;
  if (!base || !token || !app)
    return { code: 2, line: "support precheck: set FEEDBACKCTL_URL, FEEDBACKCTL_TOKEN and FEEDBACK_APP_ID" };
  const url = new URL(`${base}/admin/v1/feedback`);
  url.searchParams.set("app", app);
  url.searchParams.set("status", env.SUPPORT_PRECHECK_STATUS || "new");
  url.searchParams.set("internal", "0"); // real users only (`support.md` rule 2)
  url.searchParams.set("limit", "1");
  try {
    const res = await fetcher(url, {
      headers: { authorization: `Bearer ${token}`, "x-actor": "support-precheck" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return { code: 2, line: `support precheck: feedback service answered ${res.status}` };
    const body = (await res.json()) as { reports?: unknown[] };
    if (!Array.isArray(body.reports)) return { code: 2, line: "support precheck: unexpected answer (no reports)" };
    return body.reports.length > 0
      ? { code: 0, line: `support precheck: work waiting for ${app}` }
      : { code: 1, line: `support precheck: nothing new for ${app}` };
  } catch (error) {
    return { code: 2, line: `support precheck: ${error instanceof Error ? error.message : String(error)}` };
  }
}

if (import.meta.main) {
  const r = await supportPrecheck(process.env);
  (r.code === 2 ? console.error : console.log)(r.line);
  process.exit(r.code);
}
