/**
 * Zero-token default precheck of the `feature` job (`docs/standards/autopilot.md` rule 18): build only what real
 * users asked for. A session opens only when at least one request waits:
 *
 * - an open Feedback report of kind `idea` (or an untriaged `question`) from a real user (`signal.ts`: not internal, not a team
 *   install, not a test or sales mail the support triage closes); or
 * - a `user_request` entry of the product's issue book (`ops/issues.json` or `docs/issues.json`: an array of
 *   `{ id, kind: "feature", user_request: true, status }`) that is not built yet (status idea, building or
 *   in_progress); or
 * - an item of a source the job names in kit.config.ts (`requests`: a forum, a product's own feedback table, store
 *   reviews; `requests.ts`) that no run has settled.
 *
 *   bun kit/core/autopilot/src/feature-precheck.ts
 *
 * Opt-in: with `ownIdeasPerWeek` on the job (`ideas.ts`, default 0) a day without a request also opens a session while
 * the week's budget has room or an idea of its own is unfinished (line `KIT_OWN_IDEA: <started>/<budget>`).
 *
 * Exit 0 = requests waiting (or an own idea allowed), 1 = none (the runner ends silently, no session), 2 = cannot tell (the Feedback service
 * or a named source failed and nothing waits in the others). A product with no Feedback connection and no issue book has no request source: exit 1.
 * The job's own `precheck` in kit.config replaces this one; `precheck: null` turns it off.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "./config.ts";
import { ideaBudget, ownIdeaLine } from "./ideas.ts";
import { holdFlagged, ISSUE_BOOKS, type RequestRead, readRequests } from "./requests.ts";
import { fromRealUser, openReports, teamInstalls } from "./signal.ts";

export type PrecheckResult = { code: 0 | 1 | 2; line: string };

const OPEN_REQUEST = new Set(["idea", "building", "in_progress"]);
/** A request: an idea still open, or a question nobody has looked at yet (a triaged question is the support job's). */
const isRequest = (r: { kind: string; status: string }) =>
  r.kind === "idea" || (r.kind === "question" && r.status === "new");

/** Ids of user-requested features in the product's issue book that are not built yet. */
export function bookRequests(repoDir: string): string[] {
  const out: string[] = [];
  for (const rel of ISSUE_BOOKS) {
    const file = join(repoDir, rel);
    if (!existsSync(file)) continue;
    try {
      const book = JSON.parse(readFileSync(file, "utf8")) as unknown;
      const items = Array.isArray(book) ? book : ((book as { issues?: unknown[] })?.issues ?? []);
      for (const i of items as Record<string, unknown>[])
        if (i?.kind === "feature" && i.user_request && OPEN_REQUEST.has(String(i.status)) && i.id)
          out.push(String(i.id));
    } catch {}
  }
  return out;
}

export async function featurePrecheck(
  repoDir: string,
  env: Record<string, string | undefined>,
  deps: {
    reports?: typeof openReports;
    sources?: () => Promise<RequestRead[]>;
    hold?: (reads: RequestRead[]) => void;
  } = {},
  budget: Parameters<typeof ideaBudget>[0] | null = null,
  now = Date.now(),
): Promise<PrecheckResult> {
  const r = withSources(await requestPrecheck(repoDir, env, deps), (await deps.sources?.()) ?? [], deps.hold);
  if (r.code !== 1 || !budget?.limit) return r;
  let b: ReturnType<typeof ideaBudget>;
  try {
    b = ideaBudget(budget, now);
  } catch (error) {
    return { code: 2, line: `feature precheck: own ideas: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!b.left && !b.unfinished)
    return { code: 1, line: `${r.line}; own ideas: ${b.started.length} of ${b.limit} started this week, none left` };
  const why = b.left ? `${b.started.length} of ${b.limit} started this week` : `unfinished: ${b.unfinished?.id}`;
  return { code: 0, line: `${r.line}; an own idea may run (${why})\n${ownIdeaLine(b)}` };
}

/** The named sources on top of what Feedback and the issue book said: a waiting item runs, an unread source is never "none". */
function withSources(r: PrecheckResult, reads: RequestRead[], hold?: (reads: RequestRead[]) => void): PrecheckResult {
  const waiting = reads.flatMap((x) => (x.items?.length ? [`${x.items.length} in ${x.name}`] : []));
  const unread = reads.flatMap((x) => (x.items ? [] : [`${x.name} NOT READ (${x.reason})`]));
  const line = [r.line, ...waiting, ...unread].join("; ");
  if (r.code === 0 || waiting.length) return { code: 0, line };
  if (r.code === 2 || unread.length) return { code: 2, line };
  // only items the guard flagged: no session, one line for a person (`KIT_UNTRUSTED_FLAGGED`), and not again (the
  // caller holds them). With other work waiting the runner reports and holds them after its own read.
  const flagged = reads.flatMap((x) => x.flagged);
  if (flagged.length) hold?.(reads);
  return flagged.length ? { code: 0, line: `${line}\nKIT_UNTRUSTED_FLAGGED: ${flagged.join(" ")}` } : { code: 1, line };
}

/** The job this precheck runs for (`KIT_JOB`, else the first feature job): its own-idea budget and request sources. */
async function jobOf(repoDir: string, env: Record<string, string | undefined>) {
  const s = await loadSettings(repoDir);
  const jobs = s.jobs.filter((j) => j.kind === "feature");
  const job = jobs.find((j) => j.id === env.KIT_JOB) ?? jobs[0];
  const limit = job?.ownIdeasPerWeek ?? 0;
  return {
    budget: limit ? { stateDir: s.stateDir, product: s.product, limit, timezone: s.report.timezone } : null,
    sources: () => readRequests(s, job?.requests ?? [], env),
    hold: (reads: RequestRead[]) => void holdFlagged(s.stateDir, s.product, reads),
  };
}

async function requestPrecheck(
  repoDir: string,
  env: Record<string, string | undefined>,
  deps: { reports?: typeof openReports },
): Promise<PrecheckResult> {
  const app = env.FEEDBACK_APP_ID?.trim() || env.KIT_PRODUCT?.trim() || "";
  const book = bookRequests(repoDir);
  if (book.length)
    return {
      code: 0,
      line: `feature precheck: ${book.length} user request(s) in the issue book: ${book.slice(0, 5).join(", ")}`,
    };
  if (!app) return { code: 1, line: "feature precheck: no app id and no issue book requests" };
  let feedback: Awaited<ReturnType<typeof openReports>>;
  try {
    feedback = await (deps.reports ?? openReports)(env, app);
  } catch (error) {
    return { code: 2, line: `feature precheck: feedback: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!feedback) return { code: 1, line: `feature precheck: no request source for ${app}` };
  const team = teamInstalls(env);
  const asks = feedback.reports.filter((r) => isRequest(r) && fromRealUser(r, team, feedback.classify));
  return asks.length
    ? {
        code: 0,
        line: `feature precheck: ${asks.length} real-user request(s) for ${app}: ${asks
          .slice(0, 5)
          .map((r) => r.id.slice(0, 8))
          .join(", ")}`,
      }
    : { code: 1, line: `feature precheck: no real-user request for ${app}` };
}

if (import.meta.main) {
  const r = await jobOf(process.cwd(), process.env)
    .then((j) => featurePrecheck(process.cwd(), process.env, { sources: j.sources, hold: j.hold }, j.budget))
    .catch((e: unknown): PrecheckResult => ({ code: 2, line: `feature precheck: ${String(e)}` }));
  (r.code === 2 ? console.error : console.log)(r.line);
  process.exit(r.code);
}
