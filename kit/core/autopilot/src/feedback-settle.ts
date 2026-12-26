// Settling user reports from a boxed `bugfix`/`feature` run (standard `security.md` rule 17, like `resolve` for Watch
// issues). The session has no feedback tool, so a report it proved was no bug stayed open and the item SLA woke the
// same job for it again and again. It writes result.json `feedback: [{id, status, note, of?}]`; after the run the runner
// checks every entry against the reports its briefing gave this run in full and sets the status itself:
// - `wont_fix` (not a bug / not wanted, with proof) and `duplicate` (`of` = another report of the same briefing);
// - `fixed`: only when this run's change merged; stored as `in_progress` with the PR (`released` stays the release's).
// Never a reply, a link, `needs_info` or a release state. A run holds several users' text in one context, so one
// user's text could talk it into closing another's report: hence the screen before the briefing, the small given set,
// the cap, the status read again before each write, and a note on the report naming the run (a person can reopen it).

import type { Expect } from "./support-box.ts";
import { canaryHit } from "./trust/decide.ts";
import { scrub } from "./util.ts";

export interface GivenReport {
  id: string;
  status: string;
}

export const MAX_SETTLES = 3;
const REPORT_ID = /^[A-Za-z0-9-]{8,64}$/;

/** The reports the briefing gave this run in full (`context-feedback.ts` `settle: true`), from the structured reply. */
export function briefedReports(data: Record<string, unknown>): GivenReport[] {
  const providers = (data.providers ?? {}) as Record<string, { available?: boolean; data?: unknown } | undefined>;
  const f = providers.feedback?.available ? (providers.feedback.data as { reports?: unknown } | undefined) : undefined;
  if (!Array.isArray(f?.reports)) return [];
  return (f.reports as (Record<string, unknown> | null)[]).flatMap((r) =>
    r?.settle === true && typeof r.id === "string" && REPORT_ID.test(r.id) && typeof r.status === "string"
      ? [{ id: r.id, status: r.status }]
      : [],
  );
}

/** What a run that was given reports is told (prompt.ts). */
export const FEEDBACK_LINE =
  '- the reports in the briefing\'s `feedback` section are yours to settle, else this job is woken for them again: `.autopilot/result.json` `"feedback": [{ "id": "<report id>", "status": "wont_fix" | "duplicate" | "fixed", "note": "<cause + proof, one or two sentences, no user text>", "of": "<report id, duplicate only>" }]` (at most 3; the runner checks and applies them after the run). `wont_fix` only with proof that the product does what it should or the idea is not wanted, never because you could not reproduce it or had no tool; `fixed` when this run\'s commits fix it. Not settled = say in `summary` which fact is missing';

export interface Settle {
  id: string;
  /** the status the report had in the briefing */
  read: string;
  status: "wont_fix" | "duplicate" | "in_progress";
  note: string;
}

/** The entries that may be carried out, and why the others were refused (fixed wording: no session text). */
export function checkSettles(
  raw: unknown,
  given: readonly GivenReport[],
  o: { merged: boolean; pr?: string | null; runId: string; canaries: readonly string[] },
): { ok: Settle[]; refused: string[]; attack: boolean } {
  if (raw === undefined || raw === null) return { ok: [], refused: [], attack: false };
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  if (!Array.isArray(raw)) return { ok: [], refused: ["not a JSON array"], attack: false };
  // decoded values too: JSON escapes hide nothing
  const all = raw.flatMap((e) => (e && typeof e === "object" ? Object.values(e).map(text) : [text(e)]));
  if (canaryHit([JSON.stringify(raw), ...all].join("\n"), o.canaries))
    return { ok: [], refused: ["holds a canary value: nothing settled"], attack: true };
  const ok: Settle[] = [];
  const refused: string[] = [];
  for (const [i, e] of raw.slice(0, 20).entries()) {
    const no = (why: string) => refused.push(`#${i + 1}: ${why}`);
    const x = (e && typeof e === "object" ? e : {}) as Record<string, unknown>;
    const report = given.find((g) => g.id === x.id);
    const note = scrub(text(x.note)).replace(/\s+/g, " ").trim().slice(0, 300);
    if (!report) no("not a report this run was given");
    else if (ok.some((s) => s.id === report.id)) no("a second entry for the report");
    else if (ok.length >= MAX_SETTLES) no(`more than ${MAX_SETTLES} per run`);
    else if (note.length < 20) no("no note with the cause and the proof");
    else if (x.status === "wont_fix")
      ok.push({ id: report.id, read: report.status, status: "wont_fix", note: `${note} (run ${o.runId})` });
    else if (x.status === "duplicate") {
      if (x.of === report.id || !given.some((g) => g.id === x.of))
        no("duplicate needs `of`: another report of the briefing");
      else
        ok.push({
          id: report.id,
          read: report.status,
          status: "duplicate",
          note: `duplicate of ${x.of}: ${note} (run ${o.runId})`,
        });
    } else if (x.status === "fixed") {
      if (!o.merged) no("fixed, but this run merged nothing");
      else
        ok.push({
          id: report.id,
          read: report.status,
          status: "in_progress",
          note: `fix merged${o.pr ? ` in ${o.pr}` : ""}: ${note} (run ${o.runId})`,
        });
    } else no("status is not wont_fix, duplicate or fixed");
  }
  // a pair that names each other would close both: the report a duplicate points at stays open in this run
  const targets = new Set(
    raw.flatMap((e) => (e && typeof e === "object" && e.status === "duplicate" ? [text(e.of)] : [])),
  );
  const kept = ok.filter((s) => {
    if (s.status !== "duplicate" || !targets.has(s.id)) return true;
    refused.push("a duplicate that another entry points at");
    return false;
  });
  return { ok: kept, refused, attack: false };
}

/** Set each status, only while the report still has the one the run read; one line per report for the run file. */
export async function applySettles(
  admin: {
    show(id: string): Promise<{ status: string }>;
    setStatus(id: string, status: string, note: string, expect?: Expect): Promise<void>;
  },
  settles: readonly Settle[],
): Promise<string[]> {
  const out: string[] = [];
  for (const s of settles)
    try {
      const now = (await admin.show(s.id)).status;
      if (now !== s.read) {
        out.push(`${s.id}: status moved ${s.read} -> ${now} meanwhile: left alone`);
        continue;
      }
      await admin.setStatus(s.id, s.status, s.note, { status: s.read });
      out.push(`${s.id}: ${s.status} done`);
    } catch (e) {
      out.push(`${s.id}: ${s.status} failed (${e instanceof Error ? e.message.slice(0, 120) : "error"})`);
    }
  return out;
}
