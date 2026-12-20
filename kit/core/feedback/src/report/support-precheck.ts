/**
 * Zero-token precheck of the `support` autopilot job (`docs/standards/support.md`, skill `kit-support`). It first
 * settles what needs no session (`triage.ts`: our own test reports, unsolicited sales mail and copies of another
 * report are closed with a note, never answered), then says whether a real user's report still waits for a person:
 * every `new` report, a `triaged` report that is not a bug (a question the bug job left) and a `needs_info` report
 * with no answer for 48 h. So questions get an answer within a day instead of sitting next to the bugs.
 *
 *   bun kit/core/feedback/src/report/support-precheck.ts
 *
 * Exit 0 = work waiting (run the job), 1 = nothing to do (the runner ends silently), 2 = cannot tell (not
 * configured or the service failed: reported as a failed run, never read as "nothing").
 * Environment: `FEEDBACKCTL_URL` + `FEEDBACKCTL_TOKEN` (the admin token; the same names as `feedbackctl`), else the
 * host's `feedbackctl` on PATH (it reads its token itself); app id `FEEDBACK_APP_ID`, else the runner's
 * `KIT_PRODUCT`. `SUPPORT_PRECHECK_SWEEP=0` only reports what the sweep would close.
 * Waiting reports are screened (`screen.ts`: rules + the host's `KIT_SUPPORT_SCREEN`); flagged ids go out as a
 * `KIT_UNTRUSTED_FLAGGED: <ids>` line, so the run merges nothing on its own and its prompt warns about them.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { screenText } from "./screen.ts";
import { apiAdmin, cliAdmin, type FeedbackAdmin, STALE_MS, sweep } from "./triage.ts";

export type PrecheckResult = { code: 0 | 1 | 2; line: string };

function onPath(name: string, env: Record<string, string | undefined>): string | undefined {
  for (const dir of (env.PATH ?? "").split(":")) if (dir && existsSync(join(dir, name))) return join(dir, name);
  return undefined;
}

/** The admin connection the environment allows, or why there is none. */
export function adminFrom(
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
): FeedbackAdmin | string {
  const base = env.FEEDBACKCTL_URL?.trim();
  const token = env.FEEDBACKCTL_TOKEN?.trim();
  if (base && token) return apiAdmin(base, token, fetcher);
  const cli = onPath("feedbackctl", env);
  if (cli) return cliAdmin(cli);
  return "set FEEDBACKCTL_URL and FEEDBACKCTL_TOKEN, or install feedbackctl on this host";
}

export async function supportPrecheck(
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
): Promise<PrecheckResult> {
  const app = env.FEEDBACK_APP_ID?.trim() || env.KIT_PRODUCT?.trim();
  const admin = adminFrom(env, fetcher);
  if (typeof admin === "string") return { code: 2, line: `support precheck: ${admin}` };
  if (!app) return { code: 2, line: "support precheck: set FEEDBACK_APP_ID" };
  try {
    const r = await sweep(admin, app, { apply: env.SUPPORT_PRECHECK_SWEEP !== "0", now });
    const closed = r.closed.length
      ? `; closed ${r.closed.length} (${r.closed.map((c) => `${c.id.slice(0, 8)} ${c.close}`).join(", ")})`
      : "";
    const oldest = r.stale.length ? Math.max(...r.stale.map((s) => now - s.created_at)) : 0;
    const stale = r.stale.length
      ? `; ${r.stale.length} open > ${STALE_MS / 3600_000} h (oldest ${Math.floor(oldest / 86400_000)} d)`
      : "";
    if (r.errors.length && !r.waiting.length)
      return { code: 2, line: `support precheck: ${app}: ${r.errors.slice(0, 2).join("; ")}${closed}` };
    // guard screen of what the agent will read (standard `security.md` rule 2): a flagged report never reaches a
    // session. It leaves the queue for a person (status `needs_info`, which the user sees as "received", with the
    // guard's note) and the rest goes on. Only a report that stays in the queue makes this run hostile (no session,
    // one digest line): one whose status could not be set, one the host's judge could not screen (it waits for a
    // later screen), or every waiting report flagged (no work is lost and the digest names them).
    const flagged: string[] = [];
    const held: string[] = [];
    const labels = new Set<string>();
    const forPerson: string[] = [];
    let left = 0;
    for (const w of r.waiting) {
      const subject = typeof w.diagnostics?.email_subject === "string" ? w.diagnostics.email_subject : "";
      const s = await screenText(`${subject}\n${w.message ?? w.message_preview ?? ""}`, env, app);
      if (s.unscreened) {
        held.push(w.id);
        labels.add("unscreened");
        continue;
      }
      if (!s.flagged) {
        left += 1;
        continue;
      }
      // already held for a person by an earlier screen: it stays there (the item SLA escalates it), no new move
      if (w.status === "needs_info") {
        forPerson.push(w.id);
        continue;
      }
      for (const l of s.labels) labels.add(l);
      const note = `guard: possible prompt injection (${s.labels.join(", ")}); for a person`;
      const moved =
        env.SUPPORT_PRECHECK_SWEEP !== "0" &&
        (await admin.setStatus(w.id, "needs_info", note).then(
          () => true,
          () => false,
        ));
      (moved ? flagged : held).push(w.id);
    }
    const hostile = held.length ? held : left === 0 ? flagged : [];
    const flagLine = hostile.length ? `\nKIT_UNTRUSTED_FLAGGED: ${hostile.join(" ")} (${[...labels].join(", ")})` : "";
    const guard =
      flagged.length || held.length ? `; guard: ${flagged.length} moved to needs_info, ${held.length} held` : "";
    const waiting = r.waiting.length - forPerson.length;
    const person = forPerson.length ? `; ${forPerson.length} held for a person` : "";
    return waiting
      ? {
          code: 0,
          line: `support precheck: ${waiting} waiting for ${app}${closed}${stale}${guard}${person}${flagLine}`,
        }
      : { code: 1, line: `support precheck: nothing waiting for ${app}${closed}${stale}${person}` };
  } catch (error) {
    return { code: 2, line: `support precheck: ${error instanceof Error ? error.message : String(error)}` };
  }
}

if (import.meta.main) {
  const r = await supportPrecheck(process.env);
  (r.code === 2 ? console.error : console.log)(r.line);
  process.exit(r.code);
}
