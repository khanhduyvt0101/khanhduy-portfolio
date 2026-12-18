import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { advisorCalls, advisorSummary } from "./advisor.ts";
import { waitsForOwner } from "./asks.ts";
import { Ledger, type ReportRow } from "./ledger.ts";
import { digestLines } from "./security/state.ts";
import { ATTEMPT_CAP, cappedSince, TO_DIGEST } from "./signal.ts";
import { unboxedLines } from "./trust/unboxed.ts";
import type { Exec, RunRecord, Settings } from "./types.ts";
import { realExec, scrub, shell, writeAtomic } from "./util.ts";

/**
 * Messages to the owner (docs/standards/reporting.md). The runner composes every message from run data, so it
 * costs no tokens and always has the same shape: `[<product>] <job> · <severity>: <what happened>` plus at most
 * five short lines. Routine success sends nothing; a repeated failure only counts; the rest waits for the digest.
 * Issues reach the owner only when URGENT, at most twice per incident: `[<product>] urgent · <title>: <what>`.
 */
export type Severity = "ok" | "needs you" | "failed";

/** English phrases. `report.phrases` overrides or translates any of them; the three severity words are fixed. */
export const PHRASES: Record<string, string> = {
  released: "released",
  merged: "merged",
  scheduled: "release booked for its window",
  pr_open: "pull request waits for review",
  merge_queued: "merge queued; the product merges it once its checks pass",
  no_change: "nothing to do",
  no_merge: "done",
  human_needed: "blocked until you act",
  gate_failed: "checks still fail after 2 fix rounds",
  deploy_failed: "deploy failed",
  verify_failed: "deployed, but the health check fails",
  agent_error: "the agent stopped with an error",
  timeout: "ran out of time",
  killed: "the run was interrupted",
  abandoned: "the run died without finishing",
  runner_error: "the runner failed",
  merge_conflict: "the base moved and the change no longer applies",
  merge_failed: "merge failed; the pull request stays open",
  preflight_failed: "this machine cannot release yet (release preflight); the pull request stays open",
  over_budget: "daily spend cap reached; no agent runs until it frees up",
  quota: "model quota ran out; agent starts paused",
  paused: "held by the kill switch",
  rate_limited: "too many urgent starts this hour",
  busy: "too many agent runs on this machine",
  failed_runs: "failed",
  recovered: "failed, since settled",
  changed: "changed",
  do: "do",
  why: "why",
  details: "details",
  daily: "daily",
  runs: "runs",
  shipped: "shipped",
  review: "to review",
  review_do: "review",
  repeated: "repeated",
  over_spend: "over budget",
  quiet: "quiet",
  products: "products",
  release_streak: "releases failing",
  advisor_week: "advisor, last 7 days",
  hardware_checks: "hardware checks not run",
  owner_fyi: "only you can (FYI, nothing waits)",
  growth_decisions: "growth decided (FYI)",
  capped: `stopped after ${ATTEMPT_CAP} fix runs, yours to decide`,
  handed: "not done automatically (FYI)",
  security: "security: held by the decision layer",
  speed_week: "speed, last 7 days (week before)",
  slower: "slower",
};

const t = (s: Settings, key: string) => s.report.phrases[key] ?? PHRASES[key] ?? key.replaceAll("_", " ");
const one = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Hard cap: at most `maxLines` lines and `max` characters. The first line (the project) is never shortened. */
export function cap(text: string, max: number, maxLines = 6): string {
  const lines = text.split("\n").filter(Boolean).slice(0, maxLines);
  for (let over = lines.join("\n").length - max; over > 0; over = lines.join("\n").length - max) {
    const i = lines.reduce((best, l, n) => (n > 0 && l.length > (lines[best]?.length ?? 0) ? n : best), 1);
    const line = lines[i] ?? "";
    if (lines.length < 2 || line.length <= 24) break;
    lines[i] = `${line.slice(0, Math.max(23, line.length - over - 1))}…`;
  }
  return lines.join("\n").slice(0, max);
}

/** Who must hear about this run now. `null` = nobody: it is routine and at most a number in the digest. */
export function classify(r: RunRecord): Severity | null {
  // A spend cap stops every run of the product until the window moves on: the owner hears it once a day.
  if (r.outcome === "over_budget") return "needs you";
  // The one "needs you" rule (`asks.ts` waitsForOwner, the same word on the hub via `runResult`): an owner ask
  // (`needs: owner(money|identity|legal|destructive|device)`) reaches the owner at once, even from a failed run (a deploy that
  // stopped at a 2FA prompt). Any other ask is handed off (follow-up job or the job's next run): never "needs you".
  if (waitsForOwner(r)) return "needs you";
  // Failed and no-change runs wait for the digest. Claimed urgent issues have their own two messages.
  if (r.status !== "ok" || r.outcome === "no_change") return null;
  if (r.kind === "bugfix") return null;
  return r.kind === "release" && r.outcome === "released" ? "ok" : null;
}

const detailPath = (s: Settings, product: string, name: string) => join(s.stateDir, "runs", product, `${name}.md`);

export function compose(s: Settings, r: RunRecord, severity: Severity): string {
  const lines = [`[${r.product}] ${r.job} · ${severity}: ${t(s, r.outcome)}`];
  if (r.summary) lines.push(`${t(s, "changed")}: ${one(r.summary, 240)}`);
  if (severity === "needs you") lines.push(`${t(s, "do")}: ${one(r.action || r.detail, 200)}`);
  else if (severity === "failed" && r.detail) lines.push(`${t(s, "why")}: ${one(r.detail, 200)}`);
  lines.push(`${t(s, "details")}: ${r.pr_url ?? detailPath(s, r.product, r.run_id)}`);
  return cap(lines.join("\n"), s.report.maxChars);
}

function inQuietHours(s: Settings, now: number): boolean {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(s.report.quietHours ?? "");
  if (!m) return false;
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: s.report.timezone, hour: "2-digit", minute: "2-digit" });
  const [h, min] = fmt.format(new Date(now)).split(":").map(Number);
  const cur = (h ?? 0) * 60 + (min ?? 0);
  const from = Number(m[1]) * 60 + Number(m[2]);
  const to = Number(m[3]) * 60 + Number(m[4]);
  return from <= to ? cur >= from && cur < to : cur >= from || cur < to;
}

/** The mail body of a report for a `mail` sink: the first line as subject, the text as is and as escaped HTML. */
export function reportMail(to: string, row: Pick<ReportRow, "text">) {
  const esc = (text: string) => text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] ?? c);
  const subject = (row.text.split("\n")[0] ?? "").trim().slice(0, 200) || "report";
  return { to, subject, text: row.text, html: `<pre style="font:inherit;white-space:pre-wrap">${esc(row.text)}</pre>` };
}

export interface ReportIo {
  exec?: Exec;
  /** Stand-in for the network in tests. */
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  now?: number;
}

/** The one seam every message leaves through. True when every configured sink took it. */
export async function deliver(s: Settings, row: ReportRow, io: ReportIo = {}): Promise<boolean> {
  const env = io.env ?? process.env;
  let ok = true;
  for (const sink of s.report.sinks) {
    try {
      if (sink.type === "webhook") {
        const url = env[sink.urlEnv];
        if (!url) throw new Error(`${sink.urlEnv} is not set`);
        const body = { text: row.text, content: row.text, product: row.product, job: row.job, severity: row.severity };
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } else if (sink.type === "mail") {
        const url = env[sink.urlEnv];
        if (!url) throw new Error(`${sink.urlEnv} is not set`);
        const secret = sink.secretEnv ? env[sink.secretEnv] : undefined;
        if (sink.secretEnv && !secret) throw new Error(`${sink.secretEnv} is not set`);
        const res = await (io.fetch ?? fetch)(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(secret ? { authorization: `Bearer ${secret}`, "x-watch-relay-secret": secret } : {}),
          },
          body: JSON.stringify(reportMail(sink.to, row)),
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } else {
        const vars = { KIT_REPORT_PRODUCT: row.product, KIT_REPORT_JOB: row.job, KIT_REPORT_SEVERITY: row.severity };
        const r = await (io.exec ?? realExec)(shell(sink.run), { stdin: row.text, env: vars, timeoutS: 60 });
        if (r.code !== 0) throw new Error(`exit ${r.code}`);
      }
    } catch {
      ok = false;
    }
  }
  return ok;
}

/** Send what is held (quiet hours, a sink that was down). Messages older than 3 days are not sent any more. */
export async function flushReports(ledger: Ledger, s: Settings, product: string, io: ReportIo = {}): Promise<number> {
  const now = io.now ?? Date.now();
  if (inQuietHours(s, now)) return 0;
  let sent = 0;
  for (const row of ledger.reports(product, now - 3 * 86400_000, true)) {
    if (!(await deliver(s, row, io))) continue;
    ledger.markSent(row.id, now);
    sent += 1;
  }
  return sent;
}

/** File sink (always on): one log per product, written before anything is sent. */
function storeReport(ledger: Ledger, s: Settings, raw: ReportRow): void {
  // what the ledger keeps is what every sink later sends: redacted once, here
  const row = { ...raw, text: scrub(raw.text) };
  ledger.addReport(row);
  mkdirSync(join(s.stateDir, "reports"), { recursive: true });
  const stamp = new Date(row.created_at).toISOString();
  appendFileSync(join(s.stateDir, "reports", `${row.product}.log`), `--- ${stamp}\n${row.text}\n`);
}

async function post(ledger: Ledger, s: Settings, row: ReportRow, io: ReportIo): Promise<void> {
  storeReport(ledger, s, row);
  await flushReports(ledger, s, row.product, io);
}

export type Lane = "sent" | "held" | "repeat" | "silent";

/** A run that claimed an urgent issue; `owner` = its start message opened the incident (it sends the outcome). */
export interface UrgentRun {
  title: string;
  owner: boolean;
}

/**
 * Report one finished run. `output` (agent output, gate failure) only goes to the detail file. An urgent run sends
 * its outcome only when it owns the incident; any other run of the incident stays silent (digest).
 */
export async function reportRun(
  ledger: Ledger,
  s: Settings,
  r: RunRecord,
  output = "",
  io: ReportIo = {},
  urgent: UrgentRun | null = null,
): Promise<{ lane: Lane; text: string }> {
  const now = io.now ?? Date.now();
  const report = stageRunReport(ledger, s, r, output, now, urgent);
  if (report.lane !== "held") return report;
  await flushReports(ledger, s, r.product, io);
  return { ...report, lane: ledger.reports(r.product, now, true).some((x) => x.id === r.run_id) ? "held" : "sent" };
}

function runCost(r: RunRecord): string {
  return r.cost_known || r.cost_usd ? `$${r.cost_usd.toFixed(2)}` : "$? (cost unknown)";
}

/** Write the local report and enqueue its notification without waiting for any sink. */
export function stageRunReport(
  ledger: Ledger,
  s: Settings,
  r: RunRecord,
  output = "",
  now = Date.now(),
  urgent: UrgentRun | null = null,
): { lane: Lane; text: string } {
  const severity = urgent ? null : classify(r);
  const end = urgent ? urgentOutcome(s, r, urgent.title) : null;
  const localSeverity = waitsForOwner(r) ? "needs you" : r.status === "ok" || r.status === "skipped" ? "ok" : "failed";
  const text = end?.text ?? compose(s, r, severity ?? localSeverity);
  if (r.status !== "skipped") {
    const facts = `${r.status} / ${r.outcome} · ${r.turns} turns · ${runCost(r)} · ${JSON.stringify(r.phases)}`;
    // the chat line is shortened; the run file keeps the agent's summary and ask whole
    const whole = [r.summary && `summary: ${r.summary}`, r.action && `action: ${r.action}`].filter(Boolean).join("\n");
    // the one redaction step before anything of the run is stored (standard `security.md` rule 8)
    writeAtomic(
      detailPath(s, r.product, r.run_id),
      scrub(`${text}\n\n${whole}\n\n${facts}\n\n${r.detail}\n\n${output}\n`),
    );
  }
  if (end && urgent?.owner) {
    const row = { id: r.run_id, product: r.product, job: "urgent", key: `${r.product}|urgent|outcome` };
    storeReport(ledger, s, { ...row, severity: end.severity, text, created_at: now, sent_at: null, repeats: 0 });
    return { lane: "held", text };
  }
  if (!severity) return { lane: "silent", text };
  const key = `${r.product}|${r.job}|${r.outcome}`;
  const prior = severity === "ok" ? null : ledger.lastReport(key, now - s.report.dedupeWindowH * 3600_000);
  if (prior) {
    ledger.bumpRepeat(prior.id);
    return { lane: "repeat", text };
  }
  const row = { id: r.run_id, product: r.product, job: r.job, key, severity, text, created_at: now, sent_at: null };
  storeReport(ledger, s, { ...row, repeats: 0 });
  return { lane: "held", text };
}

const urgentHead = (s: Settings, title: string) => `[${s.product}] urgent · ${one(title || "urgent issue", 120)}`;

/** The second (last) message of an urgent incident, from the run's outcome. */
export function urgentOutcome(s: Settings, r: RunRecord, title: string): { text: string; severity: Severity } {
  const sha = (r.commit ?? "").slice(0, 7);
  let what: string;
  let severity: Severity = "ok";
  if (r.outcome === "released") what = `fixed in ${sha}, deployed`;
  else if (r.outcome === "merged") what = `fixed in ${sha}, merged (no deploy step)`;
  else if (r.outcome === "scheduled") what = `fix ready, release booked: ${r.detail || t(s, "scheduled")}`;
  else if (r.outcome === "no_change" && !r.action) what = `no fix made: ${r.summary || t(s, "no_change")}`;
  else if (r.status === "skipped") {
    what = `stopped: ${t(s, r.outcome)}`;
    severity = "failed";
  } else if (r.handoff === "retry" || r.handoff === "followup") {
    // self-handling: the follow-up job re-runs or finishes it; the owner is not asked
    what = `not fixed yet: the follow-up job takes it (${one(r.action || t(s, r.outcome), 160)})`;
    severity = "failed";
  } else {
    severity = "needs you";
    what = `not fixed: needs you (${one(r.pr_url && r.outcome === "pr_open" ? `${t(s, "review_do")} ${r.pr_url}` : r.action || t(s, r.outcome), 160)})`;
  }
  const details = `${t(s, "details")}: ${r.pr_url ?? detailPath(s, r.product, r.run_id)}`;
  return { text: cap(`${urgentHead(s, title)}: ${one(what, 240)}\n${details}`, s.report.maxChars), severity };
}

/**
 * The first message of an urgent incident: `agent fixing (run <id>)` (`kind` "start", from the run) or
 * `no agent started: <why>` (`kind` = the trigger guard's reason). An incident is open while any urgent message of
 * the product is younger than the trigger cooldown: a second issue of it sends nothing. A no-start for the same
 * reason is sent once per `dedupeWindowH`. True when this call opened the incident (the run then owns the outcome).
 */
export async function reportUrgent(
  ledger: Ledger,
  s: Settings,
  u: { id: string; title: string; kind: string; what: string },
  io: ReportIo = {},
): Promise<boolean> {
  const now = io.now ?? Date.now();
  const win = (s.trigger?.cooldownMin ?? 10) * 60_000;
  const prefix = `${s.product}|urgent|`;
  if (ledger.reports(s.product, now - win).some((x) => x.key.startsWith(prefix))) return false;
  const key = `${prefix}${u.kind}`;
  if (u.kind !== "start" && ledger.lastReport(key, now - s.report.dedupeWindowH * 3600_000)) return false;
  const text = cap(`${urgentHead(s, u.title)}: ${one(u.what, 240)}`, s.report.maxChars);
  const severity: Severity = u.kind === "start" ? "ok" : "failed";
  await post(
    ledger,
    s,
    { id: u.id, product: s.product, job: "urgent", key, severity, text, created_at: now, sent_at: null, repeats: 0 },
    io,
  );
  return true;
}

/**
 * A confirmed attack the decision layer saw (a canary value in a change): one urgent message per product and kind
 * within 24 h (standard `security.md` rule 4), independent of the urgent-incident cooldown, so it is never swallowed by
 * an incident message sent minutes before.
 */
export async function reportSecurity(
  ledger: Ledger,
  s: Settings,
  u: { id: string; kind: string; what: string },
  io: ReportIo = {},
): Promise<boolean> {
  const now = io.now ?? Date.now();
  const key = `${s.product}|security|${u.kind}`;
  if (ledger.lastReport(key, now - 86400_000)) return false;
  const text = cap(`${urgentHead(s, `security: ${u.kind}`)}: ${one(u.what, 240)}`, s.report.maxChars);
  const row = { id: u.id, product: s.product, job: "security", key, severity: "failed" as Severity, text };
  await post(ledger, s, { ...row, created_at: now, sent_at: null, repeats: 0 }, io);
  return true;
}

/** Guard reasons that mean no agent works on a new urgent issue; the others (running, cooldown, duplicate) belong to an open incident. */
const NO_START = new Set(["paused", "quota", "rate_limited", "busy"]);

/** The trigger guard held a new urgent issue: tell the owner once per incident (`no agent started: <why>`). */
export async function reportNoStart(
  s: Settings,
  d: { reason: string; issue: string | null },
  io: ReportIo = {},
): Promise<boolean> {
  if (!NO_START.has(d.reason)) return false;
  const now = io.now ?? Date.now();
  const ledger = Ledger.open(s.stateDir);
  try {
    const u = { id: `nostart:${s.product}:${now}`, title: d.issue ?? "", kind: d.reason };
    return await reportUrgent(ledger, s, { ...u, what: `no agent started: ${t(s, d.reason)}` }, io);
  } finally {
    ledger.close();
  }
}

const count = (n: number, word: string) => (n ? `${n} ${word}` : "");
const join3 = (items: string[], sep: string) =>
  items.slice(0, 3).join(sep) + (items.length > 3 ? ` (+${items.length - 3})` : "");

/** Outcomes of a run that tried to ship and did not; `released` is the success. */
const RELEASE_FAILED = new Set(["deploy_failed", "release_failed", "rollback", "verify_failed"]);

/**
 * Release streak guard: one line when 2 or more of the product's last 3 release attempts (30 days) failed, settled
 * or not. A re-run that ships settles each failure, so without it a release path that breaks every other time never
 * shows in the digest. Null when fine; `latest` = when the newest of those failures ended.
 */
export function releaseStreak(ledger: Ledger, s: Settings, now: number): { text: string; latest: number } | null {
  const last = ledger
    .listRuns(now - 30 * 86400_000, 2000, s.product)
    .filter(
      (r) =>
        !r.run_id.includes(".") && r.kind !== "decision" && (r.outcome === "released" || RELEASE_FAILED.has(r.outcome)),
    )
    .slice(0, 3);
  const failed = last.filter((r) => RELEASE_FAILED.has(r.outcome));
  if (failed.length < 2) return null;
  const day = (ms: number) => new Date(ms).toISOString().slice(5, 10);
  const text = `${t(s, "release_streak")}: ${failed.length} of the last ${last.length} (${failed
    .map((r) => `${r.job} ${r.outcome} ${day(r.started_at)}`)
    .join("; ")})`;
  return { text: one(text, 200), latest: Math.max(...failed.map((r) => r.ended_at ?? r.started_at)) };
}

/**
 * The daily digest of one product: everything that was not worth a message of its own since the last digest.
 * Nothing shipped, nothing to review, nothing repeated: no message.
 */
/** The `hardware-check: <check>` notes of a run summary: checks no Simulator or emulator can make (one line each). */
export function hardwareChecks(summary: string): string[] {
  return [...summary.matchAll(/\bhardware-check:[ \t]*([^\n;]+)/gi)].map((m) => one(m[1] ?? "", 90)).filter(Boolean);
}

/**
 * The `owner-fyi: <step>` notes of a run summary: a step only the owner himself can pass (his passkey, Touch ID, a
 * cable) that is not extra spending, so nothing waits for him (owner 2026-12-15: he is asked only for money).
 */
export function ownerFyi(summary: string): string[] {
  return [...summary.matchAll(/\bowner-fyi:[ \t]*([^\n;]+)/gi)].map((m) => one(m[1] ?? "", 90)).filter(Boolean);
}

/**
 * The `growth-decision: <id> <change>` notes of a run summary: growth changes a job decided, applied and logged in the
 * product's `docs/growth-decisions.md` (`growth.md` rules 5 and 24), such as posting less on a channel. The digest
 * lists them for the owner as information; nothing waits for his answer.
 */
export function growthDecisions(summary: string): string[] {
  return [...summary.matchAll(/\bgrowth-decision:[ \t]*([^\n;]+)/gi)].map((m) => one(m[1] ?? "", 90)).filter(Boolean);
}

export async function digest(ledger: Ledger, s: Settings, io: ReportIo = {}): Promise<{ sent: boolean; text: string }> {
  const now = io.now ?? Date.now();
  const p = s.product;
  const key = `${p}|${t(s, "daily")}|digest`;
  const since = ledger.lastReport(key, now - 7 * 86400_000)?.created_at ?? now - 86400_000;
  const listed = ledger.listRuns(since - 86400_000, 2000, p);
  // Runs settled since (`autopilot close`, the follow-up's verified re-run): their failure or PR is done, not news.
  const closed = new Set(listed.filter((r) => r.run_id.endsWith(".closed")).map((r) => r.run_id.slice(0, -7)));
  // a `decision` row only settles an earlier run's ask, and `<run>.closed` / `.unsettled` rows are the follow-up's
  // markers for another run: none of them is a run of its own (a marker counted every handed-on failure twice)
  const runs = listed.filter((r) => (r.ended_at ?? 0) > since && r.kind !== "decision" && !r.run_id.includes("."));
  // an ad-hoc PR has its owner; a closed run's PR was landed or closed with a reason
  // Only owner holds wait for review. The follow-up closes other holds (security.md rule 19).
  const prs = runs.filter(
    (r) =>
      r.outcome === "pr_open" &&
      r.kind !== "adhoc" &&
      !closed.has(r.run_id) &&
      (waitsForOwner(r) || !/^held\b/.test(r.detail)),
  );
  const shipped = runs.filter((r) => ["merged", "released"].includes(r.outcome) && !classify(r));
  const repeats = ledger.reports(p, since - s.report.dedupeWindowH * 3600_000).filter((x) => x.repeats > 0);
  // Failures: one counter per job and outcome, including repeated runs in an urgent incident. A failure already
  // settled is listed as recovered and never makes the day "failed": the owner read "failed" as still broken.
  const fails = new Map<string, number>();
  const recovered = new Map<string, number>();
  for (const r of runs)
    if (!["ok", "skipped", "running"].includes(r.status)) {
      const into = closed.has(r.run_id) ? recovered : fails;
      into.set(`${r.job} ${r.outcome}`, (into.get(`${r.job} ${r.outcome}`) ?? 0) + 1);
    }
  const over = runs.filter((r) => r.cost_usd > (s.jobs.find((j) => j.id === r.job)?.maxBudgetUsd ?? Infinity));
  // checks only real hardware could make (prompt rule: never a decision, listed here once a day)
  const hardware = [...new Set(runs.flatMap((r) => hardwareChecks(r.summary)))];
  const fyi = [...new Set(runs.flatMap((r) => ownerFyi(r.summary)))];
  // growth changes jobs made and logged (caps, holds, mix): the owner sees them, nothing waits for him
  const decided = [...new Set(runs.flatMap((r) => growthDecisions(r.summary)))];
  // findings the daily security scan saw first since the last digest (precheck report, no agent needed)
  // the lever line first: the digest's caps never cut it
  const security = [...unboxedLines(s.stateDir, p, since), ...digestLines(s.stateDir, p, since)];
  // real-signal rule (`autopilot.md` rule 18): issues that reached the fix-run cap, and fixes or asks of jobs that act
  // on no real signal, which the follow-up job hands here instead of to an agent session
  const capped = cappedSince(s.stateDir, p, since).map((c) => `${c.id} ${one(c.title, 50)}`);
  const handed = listed
    .filter((r) => r.outcome === TO_DIGEST && r.run_id.endsWith(".unsettled") && (r.ended_at ?? 0) > since)
    .map(
      (r) =>
        `${r.job}: ${r.detail.startsWith("not agent work (tainted") ? "tainted ask, no host action: " : ""}${one(r.detail.replace(/^not agent work \([^)]*\): /, ""), 80)}`,
    );
  // the decision layer (standard `security.md`): changes from outsiders' input it held on their PR, with the reason
  const held = runs
    .filter((r) => !waitsForOwner(r) && r.detail.startsWith("held: decision deny"))
    .map((r) => `${r.job} ${one(r.detail.replace(/^held: decision deny \w+: /, ""), 70)}`);
  // held PRs the follow-up closed since (rule 19): one count, no person was asked
  const heldClosed = listed.filter(
    (r) =>
      r.run_id.endsWith(".closed") && (r.ended_at ?? 0) > since && r.summary.startsWith("held PR closed automatically"),
  ).length;
  // listed whenever there is a digest; a new failure in the streak alone is worth one (never the same one twice)
  const streak = releaseStreak(ledger, s, now);
  // the advisor's weekly use (standard `product-decisions.md` rule 8): Monday's digest only, when it was used
  const advisor =
    s.advisor && new Date(now).getUTCDay() === 1
      ? advisorSummary(advisorCalls(s.advisor.log, p, now - 7 * 86400_000))
      : null;
  const severity: Severity = prs.length ? "needs you" : repeats.length || fails.size ? "failed" : "ok";
  const head = [
    count(runs.length, t(s, "runs")),
    count(shipped.length, t(s, "shipped")),
    count(prs.length, t(s, "review")),
  ];
  const cost = runs.reduce((sum, r) => sum + r.cost_usd, 0);
  const file = detailPath(s, p, `digest-${new Date(now).toISOString().slice(0, 10)}`);
  const lines = [
    `[${p}] ${t(s, "daily")} · ${severity}: ${head.filter(Boolean).join(", ")}`,
    streak?.text ?? "", // second, so the line cap never drops it
    advisor ? `${t(s, "advisor_week")}: ${advisor}` : "",
    prs.length
      ? `${t(s, "do")}: ${t(s, "review_do")} ${join3(
          prs.map((r) => r.pr_url ?? r.job),
          " ",
        )}`
      : "",
    shipped.length
      ? `${t(s, "changed")}: ${join3(
          shipped.map((r) => one(r.summary || `${r.job} ${t(s, r.outcome)}`, 90)),
          "; ",
        )}`
      : "",
    repeats.length
      ? `${t(s, "repeated")}: ${join3(
          repeats.map((x) => `${x.key.split("|").slice(1).join(" ")} ×${x.repeats + 1}`),
          "; ",
        )}`
      : "",
    fails.size
      ? `${t(s, "failed_runs")}: ${join3(
          [...fails].map(([k, n]) => `${k} ×${n}`),
          "; ",
        )}`
      : "",
    recovered.size
      ? `${t(s, "recovered")}: ${join3(
          [...recovered].map(([k, n]) => `${k} ×${n}`),
          "; ",
        )}`
      : "",
    capped.length ? `${t(s, "capped")}: ${join3(capped, "; ")}` : "",
    decided.length ? `${t(s, "growth_decisions")}: ${join3(decided, "; ")}` : "",
    ...security,
    handed.length ? `${t(s, "handed")}: ${join3(handed, "; ")}` : "",
    held.length ? `${t(s, "security")} ×${held.length}: ${join3(held, "; ")}` : "",
    heldClosed ? `${t(s, "security")}: ${heldClosed} held PR(s) closed automatically` : "",
    hardware.length ? `${t(s, "hardware_checks")}: ${join3(hardware, "; ")}` : "",
    fyi.length ? `${t(s, "owner_fyi")}: ${join3(fyi, "; ")}` : "",
    over.length
      ? `${t(s, "over_spend")}: ${join3(
          over.map((r) => `${r.job} $${r.cost_usd.toFixed(2)}`),
          "; ",
        )}`
      : "",
    `${t(s, "details")}: ${file}`,
  ];
  const text = cap(lines.filter(Boolean).join("\n"), s.report.maxChars);
  const quiet =
    !prs.length &&
    !shipped.length &&
    !repeats.length &&
    !fails.size &&
    !over.length &&
    !hardware.length &&
    !fyi.length &&
    !decided.length &&
    !security.length &&
    !capped.length &&
    !handed.length &&
    !advisor &&
    !(streak && streak.latest > since);
  const row = { id: `digest:${p}:${now}`, product: p, job: t(s, "daily"), key, severity, text, created_at: now };
  if (quiet) {
    ledger.addReport({ ...row, text: "", sent_at: now, repeats: 0 });
    return { sent: false, text: "" };
  }
  const all = runs.map((r) => `${r.run_id} ${r.job} ${r.status}/${r.outcome} ${runCost(r)} ${r.pr_url ?? ""}`);
  writeAtomic(file, `${text}\n\n${all.join("\n")}\n(total $${cost.toFixed(2)})\n`);
  await post(ledger, s, { ...row, sent_at: null, repeats: 0 }, io);
  return { sent: true, text };
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const v = [...xs].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? (v[m] as number) : ((v[m - 1] as number) + (v[m] as number)) / 2;
};

export interface Speed {
  /** start of a run to its change merged or released, minutes (runs that shipped) */
  leadP50Min: number | null;
  /** runs whose PR the decision layer held, % of runs that opened or shipped a PR */
  heldPct: number | null;
  /** the gate phase of a run, seconds */
  gateP50S: number | null;
  runs: number;
}

/** Delivery speed of every product in this ledger over [from, to): the numbers the weekly speed line compares. */
export function speedOf(ledger: Ledger, from: number, to: number): Speed {
  const runs = ledger
    .listRuns(from, 20_000)
    .filter((r) => r.started_at < to && !r.run_id.includes(".") && !["adhoc", "decision"].includes(r.kind));
  const shipped = runs.filter((r) => ["merged", "released"].includes(r.outcome) && r.ended_at);
  const withPr = runs.filter((r) => r.pr_url);
  const held = withPr.filter((r) => /^held\b/.test(r.detail)).length;
  const lead = median(shipped.map((r) => ((r.ended_at as number) - r.started_at) / 60_000));
  const gate = median(runs.map((r) => r.phases.gate).filter((g): g is number => typeof g === "number"));
  return {
    leadP50Min: lead === null ? null : Math.round(lead),
    heldPct: withPr.length ? Math.round((100 * held) / withPr.length) : null,
    gateP50S: gate === null ? null : Math.round(gate),
    runs: runs.length,
  };
}

/**
 * One line: this week's lead time p50, held % and gate p50 against the week before. `slower` when lead time or gate
 * p50 grew by more than a fifth or held % by more than 5 points: a safety or quality change that costs delivery speed
 * says why (a `speed:` note) instead of being found later.
 */
export function speedLine(ledger: Ledger, s: Settings, now: number): { text: string; slower: boolean } {
  const week = 7 * 86400_000;
  const cur = speedOf(ledger, now - week, now);
  const prev = speedOf(ledger, now - 2 * week, now - week);
  const worse = (a: number | null, b: number | null) => a !== null && b !== null && b > 0 && a > b * 1.2;
  const slower =
    worse(cur.leadP50Min, prev.leadP50Min) ||
    worse(cur.gateP50S, prev.gateP50S) ||
    (cur.heldPct ?? 0) > (prev.heldPct ?? 0) + 5;
  const v = (x: number | null, unit: string) => (x === null ? "-" : `${x}${unit}`);
  const text = one(
    `${t(s, "speed_week")}${slower ? ` · ${t(s, "slower")}` : ""}: lead p50 ${v(cur.leadP50Min, "m")} (${v(prev.leadP50Min, "m")}), held ${v(cur.heldPct, "%")} (${v(prev.heldPct, "%")}), gate p50 ${v(cur.gateP50S, "s")} (${v(prev.gateP50S, "s")}), ${cur.runs} ${t(s, "runs")} (${prev.runs})`,
    200,
  );
  return { text, slower };
}

/** The weekly speed line as its own fleet report (`autopilot report speed`), at most once in 6 days. */
export async function speedReport(
  ledger: Ledger,
  s: Settings,
  io: ReportIo = {},
): Promise<{ sent: boolean; text: string }> {
  const now = io.now ?? Date.now();
  const key = "fleet|speed";
  const { text, slower } = speedLine(ledger, s, now);
  if (ledger.lastReport(key, now - 6 * 86400_000)) return { sent: false, text };
  const row = {
    id: `speed:${now}`,
    product: "fleet",
    job: "speed",
    key,
    severity: (slower ? "failed" : "ok") as Severity,
  };
  await post(ledger, s, { ...row, text: `[fleet] ${text}`, created_at: now, sent_at: null, repeats: 0 }, io);
  return { sent: true, text };
}

/** Optional fleet digest: one line per product that had something, the quiet ones on one line. Last 24 h. */
export async function fleetDigest(
  ledger: Ledger,
  s: Settings,
  io: ReportIo = {},
): Promise<{ sent: boolean; text: string }> {
  const now = io.now ?? Date.now();
  const all = ledger.listRuns(now - 86400_000, 5000);
  const closed = new Set(all.filter((r) => r.kind === "decision").map((r) => r.run_id.replace(/\.closed$/, "")));
  // follow-up markers (`<run>.unsettled`) are not runs; a settled failure is not a failure of the day
  const runs = all.filter((r) => r.status !== "skipped" && r.kind !== "decision" && !r.run_id.includes("."));
  const products = [...new Set(runs.map((r) => r.product))].sort();
  if (!products.length) return { sent: false, text: "" };
  const quiet: string[] = [];
  const lines: string[] = [];
  let worst: Severity = "ok";
  for (const p of products) {
    const mine = runs.filter((r) => r.product === p);
    const failed = mine.filter(
      (r) => !["ok", "running"].includes(r.status) && !waitsForOwner(r) && !closed.has(r.run_id),
    ).length;
    const needs = mine.filter(
      (r) =>
        !closed.has(r.run_id) &&
        (waitsForOwner(r) || (r.outcome === "pr_open" && !r.handoff && !/^held\b/.test(r.detail))),
    ).length;
    const shipped = mine.filter((r) => ["merged", "released"].includes(r.outcome)).length;
    if (!failed && !needs && !shipped) {
      quiet.push(p);
      continue;
    }
    if (needs) worst = "needs you";
    else if (failed && worst === "ok") worst = "failed";
    const parts = [count(shipped, t(s, "shipped")), count(needs, "needs you"), count(failed, "failed")];
    lines.push(one(`[${p}] ${parts.filter(Boolean).join(" · ")}`, 80));
  }
  const cost = runs.reduce((sum, r) => sum + r.cost_usd, 0);
  const head = `[fleet] ${t(s, "daily")} · ${worst}: ${products.length} ${t(s, "products")}, ${runs.length} ${t(s, "runs")}, $${cost.toFixed(2)}`;
  if (quiet.length) lines.push(one(`${t(s, "quiet")}: ${quiet.join(", ")}`, 200));
  // Monday: the week's delivery speed against the week before (standard `security.md`: safety never silently costs speed)
  if (new Date(now).getUTCDay() === 1) lines.unshift(speedLine(ledger, s, now).text);
  const text = cap([head, ...lines].join("\n"), 1500, 40);
  const row = { id: `fleet:${now}`, product: "fleet", job: t(s, "daily"), key: "fleet|daily", severity: worst, text };
  await post(ledger, s, { ...row, created_at: now, sent_at: null, repeats: 0 }, io);
  return { sent: true, text };
}
