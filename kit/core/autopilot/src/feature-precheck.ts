/**
 * Zero-token default precheck of the `feature` job (`docs/standards/autopilot.md` rule 18): build only what real
 * users asked for. A session opens only when at least one request waits:
 *
 * - an open Feedback report of kind `idea` (or an untriaged `question`) from a real user (`signal.ts`: not internal, not a team
 *   install, not a test or sales mail the support triage closes); or
 * - a `user_request` entry of the product's issue book (`ops/issues.json` or `docs/issues.json`: an array of
 *   `{ id, kind: "feature", user_request: true, status }`) that is not built yet (status idea, building or
 *   in_progress).
 *
 *   bun kit/core/autopilot/src/feature-precheck.ts
 *
 * Exit 0 = requests waiting, 1 = none (the runner ends silently, no session), 2 = cannot tell (the Feedback service
 * failed). A product with no Feedback connection and no issue book has no request source: exit 1.
 * The job's own `precheck` in kit.config replaces this one; `precheck: null` turns it off.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fromRealUser, openReports, teamInstalls } from "./signal.ts";

export type PrecheckResult = { code: 0 | 1 | 2; line: string };

export const ISSUE_BOOKS = ["ops/issues.json", "docs/issues.json"];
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
  deps: { reports?: typeof openReports } = {},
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
  const r = await featurePrecheck(process.cwd(), process.env).catch(
    (e: unknown): PrecheckResult => ({ code: 2, line: `feature precheck: ${String(e)}` }),
  );
  (r.code === 2 ? console.error : console.log)(r.line);
  process.exit(r.code);
}
