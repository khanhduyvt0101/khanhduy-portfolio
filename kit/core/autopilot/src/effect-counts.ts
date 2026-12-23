// What a run's typed effects came to (security.md rule 21): requests counted against what was really carried out, so a
// refused or failed request never reads as done in the run's result, its report line or the next session's prompt.
// Counts and the runner's own wording only: a command's message may quote the session, so it stays in the run file.

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { type LogRow, logRows, MAX_REQUESTS } from "./effects.ts";
import type { Job } from "./types.ts";

/** The op names of requests no declared op can be counted for. */
const UNDECLARED = "undeclared op";
const BAD_FILE = "requests";

export interface EffectTally {
  /** ops of which nothing at all was carried out */
  none: string[];
  /** requests not carried out, all ops together */
  refused: number;
  /** `outreach 0 of 5 done (kind does not match its pattern), ...`; "" when nothing was asked */
  text: string;
}

/** The runner's own refusal line of a request (`checkRequests`), as [op, why]. */
const refusalOf = (line: string): [string, string] => {
  const m = /^#\d+( [a-z0-9-]+)?: (.*)$/.exec(line);
  return m ? [m[1]?.trim() || UNDECLARED, m[2] ?? ""] : [BAD_FILE, line];
};

/** What was asked (`raw`, the session's list) against the run-file `lines` of what was done. */
export function tallyEffects(raw: unknown, job: Pick<Job, "effects">, lines: readonly string[]): EffectTally {
  const asked = new Map<string, number>();
  const add = (op: string) => asked.set(op, (asked.get(op) ?? 0) + 1);
  if (Array.isArray(raw) && raw.length <= MAX_REQUESTS)
    for (const r of raw) add(typeof r?.op === "string" && Object.hasOwn(job.effects, r.op) ? r.op : UNDECLARED);
  else if (raw !== null) add(BAD_FILE);
  const why = new Map<string, string>();
  for (const l of lines) {
    const m = /^\[effects\] decision deny: (.*)$/.exec(l);
    if (!m) continue;
    const [op, reason] = refusalOf(m[1] ?? "");
    if (!why.has(op)) why.set(op, reason);
  }
  const none: string[] = [];
  let refused = 0;
  const parts = [...asked].map(([op, n]) => {
    const done = lines.filter((l) => l === `[effects] ${op} ok` || l.startsWith(`[effects] ${op} ok `)).length;
    if (!done) none.push(op);
    refused += n - done;
    return `${op} ${done} of ${n} done${done < n && why.has(op) ? ` (${why.get(op)})` : ""}`;
  });
  return { none, refused, text: parts.join(", ") };
}

const logFile = (stateDir: string, product: string) => join(stateDir, "effects", `${product}.jsonl`);

/** Requests refused before any command ran, kept in the effects log like the others (no attempt: no day cap used). */
export function logRefused(
  refused: readonly string[],
  job: Pick<Job, "id">,
  c: { stateDir: string; product: string; runId: string },
): void {
  if (!refused.length) return;
  const at = Date.now();
  const rows = refused.map((line) => {
    const [op, note] = refusalOf(line);
    const row: LogRow = { at, run: c.runId, job: job.id, op, ok: false, note: note.slice(0, 200) };
    return `${JSON.stringify(row)}\n`;
  });
  try {
    mkdirSync(join(c.stateDir, "effects"), { recursive: true, mode: 0o700 });
    appendFileSync(logFile(c.stateDir, c.product), rows.join(""), { mode: 0o600 });
  } catch {
    // the run file still says it
  }
}

/** The runner's count of the job's newest run that asked for effects: `2030-01-07: outreach 0 of 5 done`, or "". */
export function lastEffects(stateDir: string, product: string, job: string): string {
  const rows = (logRows(logFile(stateDir, product)) ?? []).filter((r) => r.job === job && !r.attempt);
  const last = rows.at(-1);
  if (!last) return "";
  const ops = new Map<string, [done: number, asked: number]>();
  for (const r of rows.filter((x) => x.run === last.run)) {
    const [done, asked] = ops.get(r.op) ?? [0, 0];
    ops.set(r.op, [done + (r.ok ? 1 : 0), asked + 1]);
  }
  const counts = [...ops].map(([op, [done, asked]]) => `${op} ${done} of ${asked} done`);
  return `${new Date(last.at).toISOString().slice(0, 10)}: ${counts.join(", ")}`;
}
