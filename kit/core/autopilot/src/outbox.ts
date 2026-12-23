import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { askOf, housekeepingOnly, NEXT_RUN, waitsForOwner } from "./asks.ts";
import { toCron } from "./config.ts";
import {
  bridgeOf,
  type IssueState,
  queueTransition,
  rejectedTransition,
  type WatchClient,
  watchClient,
} from "./issues.ts";
import type { Ledger, OutboxRow } from "./ledger.ts";
import { checkInSlug, monitorConfig, queueMin } from "./monitors.ts";
import type { Job, RunRecord, Settings } from "./types.ts";
import { ulid, writeAtomic } from "./util.ts";

/**
 * Delivery of ledger facts to their owners: agent cost to cashbook, issue transitions to watch, one `autopilot.run`
 * event per run to watch (the hub reads runs from there), and a local JSON export of the run history. Rows stay in the outbox until the receiver accepts them; a network error or 5xx is
 * retried with back-off, a 4xx is recorded as rejected and reported (the exit code is non-zero either way).
 */
export interface FlushResult {
  delivered: number;
  failed: number;
  rejected: number;
  left: number;
  errors: string[];
}

type Outcome = { ok: true } | { ok: false; permanent: boolean; error: string };

const fromStatus = (status: number, body: string): Outcome => {
  if (status >= 200 && status < 300) return { ok: true };
  const permanent = status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status);
  return { ok: false, permanent, error: `HTTP ${status} ${body.slice(0, 120)}` };
};

/** Stable UUID from the run id: cashbook applies a write once per uuid, so a re-delivery cannot double-book. */
export function uuidOf(key: string): string {
  const h = createHash("sha256").update(key).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Why a run's cost is not booked in cashbook, or "" when it is. Deterministic, never the agent: only the production
 * runner install books (a dry run, a laptop or a test runner would book the same work twice or book fake runs), and
 * an install without a cashbook url is a silent no-op (cost stays in the ledger). A production url without its secret
 * is still queued, so the delivery failure is reported instead of losing cost quietly.
 */
export function costSkip(s: Settings): string {
  if (!s.cashbook.url) return "cashbook not configured";
  if (s.environment !== "production") return `runner environment ${s.environment}, not production`;
  return "";
}

/** Queue the cost of a finished run for cashbook (once per run id). Runs without reported usage cost nothing. */
export function queueRunCost(ledger: Ledger, s: Settings, r: RunRecord): void {
  if (costSkip(s) || r.status === "running" || (r.cost_usd === 0 && r.turns === 0)) return;
  ledger.enqueue(`${r.run_id}:cashbook`, "cashbook", {
    uuid: uuidOf(r.run_id),
    op: s.cashbook.op,
    args: {
      run_id: r.run_id,
      app: s.cashbook.project,
      // Agent runs are development work: tagged, so the cost is never counted as production runtime cost.
      env: "dev",
      job: r.job,
      kind: r.kind,
      host: r.host,
      model: r.model,
      status: r.status,
      usd: Math.round(r.cost_usd * 1e6) / 1e6,
      turns: r.turns,
      input_tokens: r.input_tokens,
      output_tokens: r.output_tokens,
      cache_read_tokens: r.cache_read_tokens,
      cache_write_tokens: r.cache_write_tokens,
      started_at: new Date(r.started_at).toISOString(),
      ended_at: new Date(r.ended_at ?? r.started_at).toISOString(),
    },
  });
}

export { housekeepingOnly };

/**
 * Every ask still open for the job's next run within `sinceMs`, oldest first:
 * - each leftover the follow-up job handed back to the job (`followup.ts` handOff, a `<run_id>.unsettled` row), and
 * - self-handling off only: the ask the job's newest real ok run left (an untagged ask handed to the next run, or an
 *   owner ask), so the next run carries it out itself (owner rule 17) instead of the ask vanishing.
 * A handed task is settled by an ok agent run of the job that started after it (that run had it in its prompt and put
 * what is left in its own `action`) or by a `.closed` row; a recorded row (`record --ask`) settles nothing. Several hand-offs of one job never hide each other.
 */
export function openAsks(
  ledger: Ledger,
  product: string,
  job: string,
  sinceMs: number,
  handedOnly = false,
): RunRecord[] {
  const all = ledger.listRuns(sinceMs, 3000, product).filter((r) => r.job === job);
  const ids = new Set(all.map((r) => r.run_id));
  const ok = all.filter((r) => r.status === "ok");
  // newest first: the newest real run of the job (no `.closed` / `.unsettled` suffix)
  const last = ok.find((r) => !r.run_id.includes("."));
  // only an agent session of the job had the handed tasks in its prompt; a recorded row (`record --ask`) did not
  const worked = ok.find((r) => !r.run_id.includes(".") && r.sessions > 0 && r.kind !== "adhoc");
  const after = (r: RunRecord) => !worked || r.started_at > worked.started_at;
  const closed = (id: string) => ids.has(`${id}.closed`);
  const handed = ok.filter(
    (r) =>
      r.run_id.endsWith(".unsettled") &&
      r.handoff === NEXT_RUN &&
      !!r.action &&
      after(r) &&
      !closed(r.run_id) &&
      !closed(r.run_id.slice(0, -".unsettled".length)),
  );
  const own =
    !handedOnly &&
    last &&
    last.handoff !== "followup" &&
    last.handoff !== "retry" &&
    askOf(last) &&
    !closed(last.run_id) &&
    // a later decision row of the job settled it (a person closed the job's wait)
    !ok.some((r) => r.run_id.endsWith(".closed") && r.started_at > last.started_at)
      ? [last]
      : [];
  return [...own, ...handed].sort((a, b) => a.started_at - b.started_at);
}

/** The newest open ask of the job (`openAsks`), or null. */
export function openAsk(
  ledger: Ledger,
  product: string,
  job: string,
  sinceMs: number,
  handedOnly = false,
): RunRecord | null {
  return openAsks(ledger, product, job, sinceMs, handedOnly).at(-1) ?? null;
}

/**
 * `result` of the `autopilot.run` event: the hub's Runs page and "decisions waiting" read this word.
 * Independent of whether the chat report is immediate or waits for the digest.
 * One rule (`asks.ts` waitsForOwner), with or without self-handling: only an owner-tagged ask is `needs_you`. A run
 * handed to the follow-up job is `ok` (an operator ask, done by the host) or `skipped` (a failure the follow-up job
 * re-runs or fixes first: the hub counts it only when that did not help, as the failure after it or the `.unsettled`
 * row); a follow-up run that left something it could not do (`left`) is `ok`: the leftover is handed to its job. Any other untagged ask (self-handling
 * off: handed to the job's next run, `next_run`) is `ok`: never a wait the owner was not asked about.
 */
export function runResult(r: RunRecord): "ok" | "needs_you" | "failed" | "skipped" | "abandoned" {
  if (r.status === "skipped") return "skipped";
  if (waitsForOwner(r)) return "needs_you";
  if (r.handoff === "retry" || r.handoff === "followup") return r.status === "ok" ? "ok" : "skipped";
  // the follow-up run did its work; what it left is handed to the task's own job (`.unsettled` row), not a failure here
  if (r.handoff === "left") return r.status === "ok" ? "ok" : "failed";
  if (r.status === "ok" || r.status === "abandoned") return r.status;
  return "failed";
}

/**
 * Queue the one `autopilot.run` watch event of a finished run (`docs/standards/tracking.md`). Deterministic, zero
 * tokens, never the agent. Production runner only (a laptop or test runner would add fake runs to the hub), same
 * rule as `costSkip`; a runner on a scratch state dir neither (`Settings.watch.eventsOff`). The outbox id and the event uuid both come from the run id: a re-queue keeps one row, and a
 * re-delivery after a lost reply is dropped by watch as a duplicate uuid, so a run is one event however often it retries.
 */
/**
 * Why this runner queues no `autopilot.run` event ("" = it does). A hand `close` / `record` run without the runner's
 * environment (no `KIT_AUTOPILOT_ENV=production`) settled the run in the ledger only: the hub never heard it and kept
 * showing the job failing while the command said the event was sent.
 */
export function eventBlocker(s: Pick<Settings, "watch" | "environment">): string {
  if (!s.watch.url) return "no watch url in kit.config";
  if (s.environment !== "production")
    return `this runner's environment is ${s.environment}, not production (set KIT_AUTOPILOT_ENV like the scheduler does)`;
  return s.watch.eventsOff ? `events off: ${s.watch.eventsOff}` : "";
}

export function queueRunEvent(ledger: Ledger, s: Settings, r: RunRecord): void {
  if (eventBlocker(s) || r.status === "running") return;
  const ended = r.ended_at ?? r.started_at;
  ledger.enqueue(`${r.run_id}:autopilot.run`, "watch-event", {
    items: [
      {
        type: "event",
        uuid: uuidOf(`${r.run_id}:autopilot.run`),
        name: "autopilot.run",
        distinct_id: r.job,
        ts: new Date(ended).toISOString(),
        environment: "production",
        ...(r.release ? { release: r.release } : {}),
        props: {
          run_id: r.run_id,
          product: r.product,
          job: r.job,
          kind: r.kind,
          result: runResult(r),
          outcome: r.outcome,
          action: r.action.slice(0, 2000),
          ask: askOf(r) ?? "",
          handoff: r.handoff ?? "",
          summary: r.summary.slice(0, 1000),
          limits: r.limits,
          cost_usd: Math.round(r.cost_usd * 1e6) / 1e6,
          // engineering.md 6.1: a session whose driver reports no cost is `unknown`, never a real 0 (readers that
          // only sum cost_usd keep working)
          ...(!r.cost_known && !r.cost_usd ? { cost: "unknown" } : {}),
          turns: r.turns,
          tokens: r.input_tokens + r.output_tokens + r.cache_read_tokens + r.cache_write_tokens,
          pr_url: r.pr_url,
          commit: r.commit ?? null,
          release: r.release ?? null,
          duration_s: Math.round((ended - r.started_at) / 1000),
          host: r.host,
          model: r.model,
        },
      },
    ],
  });
}

/** A run known to watch only (its `autopilot.run` event): the facts `closeDecision` needs, and the hub's words. */
export interface WatchRun {
  record: RunRecord;
  result: string;
  ask: string;
}

/**
 * Read a run that is not in this machine's ledger from watch: another host's runner, a moved runner, or a scratch or
 * test runner that had its own ledger and still sent its event. The hub waits on that event, so `close` must be able
 * to settle it from here. Token: the product's read token, else the write token (same as the urgent precheck).
 */
export async function watchRun(
  s: Settings,
  runId: string,
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
): Promise<WatchRun | { error: string }> {
  const token = env[s.watch.readTokenEnv]?.trim() || env[s.watch.tokenEnv]?.trim();
  if (!s.watch.url || !token)
    return { error: `no run ${runId} in the ledger (watch url or ${s.watch.readTokenEnv} not set to look there)` };
  const url = new URL(`${s.watch.url.replace(/\/+$/, "")}/v1/events`);
  for (const [k, v] of Object.entries({ project: s.watch.project, event: "autopilot.run", q: runId, limit: "50" }))
    url.searchParams.set(k, v);
  let body: { events?: { ts?: string; release?: string | null; props?: Record<string, unknown> | null }[] };
  try {
    const res = await fetcher(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return { error: `no run ${runId} in the ledger; watch answered ${res.status}` };
    body = (await res.json()) as typeof body;
  } catch (e) {
    return { error: `no run ${runId} in the ledger; watch: ${e instanceof Error ? e.message : String(e)}` };
  }
  const e = (body.events ?? []).find((x) => x.props?.run_id === runId);
  if (!e?.props) return { error: `no run ${runId} in the ledger or in watch (project ${s.watch.project})` };
  const p = e.props;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const ended = Date.parse(e.ts ?? "") || Date.now();
  const result = str(p.result);
  const record: RunRecord = {
    run_id: runId,
    product: str(p.product) || s.watch.project,
    job: str(p.job),
    kind: (str(p.kind) || "custom") as RunRecord["kind"],
    host: str(p.host),
    model: str(p.model) || null,
    status: (result === "needs_you" ? "ok" : result || "failed") as RunRecord["status"],
    outcome: str(p.outcome),
    detail: "read from watch",
    started_at: ended - (Number(p.duration_s) || 0) * 1000,
    ended_at: ended,
    timeout_s: 0,
    sessions: 0,
    turns: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0,
    pr_url: str(p.pr_url) || null,
    issues: [],
    phases: {},
    summary: str(p.summary),
    action: str(p.action),
    ...(str(p.handoff) ? { handoff: str(p.handoff) as RunRecord["handoff"] } : {}),
  };
  if (!record.job) return { error: `watch event of ${runId} has no job` };
  return { record, result, ask: str(p.ask) };
}

/**
 * Close a run that waits for the owner (`needs_you`) once the ask is settled: by a person, another session or a later
 * fix. Records one ledger row (`<run_id>.closed`, kind `decision`, `ok / decided`, the note as summary, no cost) and
 * queues its `autopilot.run` event: the hub's "decisions waiting" rule is "newest needs_you run of a job with no later
 * ok run", so the closing row clears the wait without a fake agent run. Idempotent (same row and event uuid).
 * The job's earlier failed attempts at the same change are settled with it (`earlierAttempts`).
 */
export function closeDecision(
  ledger: Ledger,
  s: Settings,
  runId: string,
  note: string,
  now = Date.now(),
  remote?: WatchRun,
): { record: RunRecord } | { error: string } {
  const local = ledger.getRun(runId);
  const r = local ?? remote?.record;
  if (!r) return { error: `no run ${runId} in the ledger` };
  if (r.product !== s.product) return { error: `run ${runId} belongs to ${r.product}, not ${s.product}` };
  // a failed run can be settled too: its cause was fixed outside a run (host, config, another release), so the
  // hub stops showing the job as failing until a newer run fails again
  // a run handed to the follow-up job (an operator ask, a failure being re-run or fixed) is settled the same way
  // a merge handed to the product's validator (`merge_queued`) is settled by the product when it lands
  const settles = local
    ? // a change the decision layer held on its PR (security.md rule 19: closed by the runner, or landed by hand)
      (r.outcome === "pr_open" && /^held\b/.test(r.detail)) ||
      runResult(r) === "needs_you" ||
      runResult(r) === "failed" ||
      !!r.handoff ||
      askOf(r) === "operator" ||
      r.outcome === "merge_queued"
    : remote?.result === "needs_you" ||
      remote?.result === "failed" ||
      !!remote?.ask ||
      !!r.handoff ||
      r.outcome === "merge_queued";
  if (!settles) return { error: `run ${runId} does not wait for anyone and did not fail (${r.status} / ${r.outcome})` };
  const text = note.trim();
  if (!text) return { error: "--note is required: what settled the ask" };
  const id = `${runId}.closed`;
  const record: RunRecord = ledger.getRun(id) ?? {
    run_id: id,
    product: r.product,
    job: r.job,
    kind: "decision",
    host: s.host,
    model: null,
    status: "ok",
    outcome: "decided",
    detail: local ? `closes ${runId}` : `closes ${runId} (run of ${r.host || "another runner"}, read from watch)`,
    started_at: now,
    ended_at: now,
    timeout_s: 0,
    sessions: 0,
    turns: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0,
    pr_url: r.pr_url,
    issues: r.issues,
    phases: {},
    summary: text.slice(0, 300),
    action: "",
  };
  ledger.upsertRun(record);
  queueRunEvent(ledger, s, record);
  if (local)
    for (const e of earlierAttempts(ledger, local))
      closeDecision(ledger, s, e.run_id, `settled with the later attempt ${runId}: ${text}`, now);
  return { record };
}

/** How far back settling a run looks for the job's earlier attempts at the same change. */
const ATTEMPT_MS = 14 * 86400_000;

/**
 * The job's earlier failed runs, not settled yet, that worked on the same change as `r`: the same PR, or issues that
 * `r` worked on too (all of them). Settling only the last attempt left the ones before it open for good: nothing else
 * closes them when the precheck finds no work left, so each aged past its budget alone (one handed to the
 * follow-up job too, whose re-run is that later attempt). A run that asks for
 * something is never one of them, and one that names neither a PR nor an issue needs its own close.
 */
export function earlierAttempts(ledger: Ledger, r: RunRecord): RunRecord[] {
  const all = ledger.listRuns(r.started_at - ATTEMPT_MS, 3000, r.product);
  const ids = new Set(all.map((x) => x.run_id));
  return all.filter(
    (x) =>
      x.job === r.job &&
      x.started_at < r.started_at &&
      !x.run_id.includes(".") &&
      !ids.has(`${x.run_id}.closed`) &&
      ["failed", "timeout", "abandoned"].includes(x.status) &&
      !askOf(x) &&
      ((!!x.pr_url && x.pr_url === r.pr_url) || (x.issues.length > 0 && x.issues.every((i) => r.issues.includes(i)))),
  );
}

/** How far back a healthy precheck looks for the job's precheck failures to settle. */
export const PRECHECK_SETTLE_MS = 14 * 86400_000;

/**
 * A healthy precheck settles the job's earlier precheck failures. A `nothing_to_do` start writes no run, so without
 * this a precheck that could not answer (its service unreachable during a host move, a timeout) stays the job's
 * newest run and the hub shows the job failing until real work comes, possibly for days. The check answering again
 * IS the recovery: each open `precheck_failed` run of the job gets its `.closed` decision row (+ event). Failures of
 * real work (gate, merge, deploy) are left alone: they need their own proof. Returns the settled run ids.
 */
export function settlePrecheckFailures(
  ledger: Ledger,
  s: Settings,
  job: string,
  byRun: string,
  now = Date.now(),
): string[] {
  const settled: string[] = [];
  for (const r of ledger.unsettledFailures(s.product, job, "precheck_failed", now - PRECHECK_SETTLE_MS)) {
    const note = `precheck healthy again: run ${byRun} found nothing to do (${new Date(now).toISOString().slice(0, 16)} UTC)`;
    if ("record" in closeDecision(ledger, s, r.run_id, note, now)) settled.push(r.run_id);
  }
  return settled;
}

/** What `autopilot record` writes: work done outside the runner (a person, another agent, a manual release). */
export interface AdhocInput {
  summary: string;
  /** environment to read `KIT_RUN_ID` from (default `process.env`; tests pass their own) */
  env?: Record<string, string | undefined>;
  /** A job of kit.config (the work counts as that job's run: an ok record clears its failing / needs-you state) or
   * any other word; default `adhoc` (a run of its own that settles nothing by itself). */
  job?: string;
  result?: "ok" | "failed" | "abandoned";
  outcome?: string;
  issues?: string[];
  /** Watch work state for `issues`; default from the facts: release -> released, commit -> fixed, pr -> pr_open. */
  issueState?: IssueState | "none";
  pr_url?: string | null;
  commit?: string | null;
  release?: string | null;
  /** Who did the work (session, unit, person); goes into the detail and the issue notes. */
  actor?: string;
  /** Runs this work settled (`autopilot close` with the summary as note). */
  settles?: string[];
  /** Settled runs not in this ledger, read from watch (`watchRun`), by run id. */
  remote?: Record<string, WatchRun>;
  started_at?: number;
  ended_at?: number;
  /** Same key = same run id (re-recording or a backfill rerun never adds a second run). */
  key?: string;
  /**
   * Work still to do, handed to the follow-up job (`followup.ts` openTasks: an `ok` run with handoff `followup` and
   * this as its `action` is an operator task; settled = `<run_id>.closed`, left = `<run_id>.unsettled`). For items
   * another tool hands to agents instead of the owner (owner-notify's hand-offs). Never an owner ask.
   */
  ask?: string;
}

const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** ULID-shaped run id; with a key every character comes from the key, so re-recording the same work (another start
 * time, a backfill rerun) keeps one run. */
export function adhocRunId(product: string, at: number, key?: string): string {
  if (!key) return ulid(at);
  const h = createHash("sha256").update(`${product}\u0000${key}`).digest();
  let id = "";
  for (let i = 0; i < 26; i++) id += B32.charAt((h[i] ?? 0) % 32);
  return id;
}

/**
 * Record work done OUTSIDE the runner (an agent session, a transient unit, a manual merge or release) as one ledger
 * run of kind `adhoc`, with the same deliveries a runner run has: its `autopilot.run` event (the hub's runs, job
 * status and decisions read only these), Watch work transitions for the issues it fixed, and `autopilot close` of
 * the runs it settled. No cost is booked (agent sessions are not product cost). Idempotent with `key`.
 */
/** The trust of the agent run this command is called from (`KIT_RUN_ID`), as a run-record field; null outside one. */
function insideRun(ledger: Ledger, env: Record<string, string | undefined>): { trust: string } | null {
  const id = env.KIT_RUN_ID?.trim();
  // a session's environment without its run id (unset by the session): not the operator's ask (final review #16).
  // Not a boundary: whoever can write the ledger can write any trust; it stops accidental laundering only.
  if (!id) return env.KIT_JOB?.trim() || env.KIT_RUN_PROFILE?.trim() ? { trust: "untrusted" } : null;
  const run = ledger.getRun(id);
  return { trust: run?.trust || "untrusted" };
}

export function recordAdhoc(
  ledger: Ledger,
  s: Settings,
  a: AdhocInput,
  now = Date.now(),
): { record: RunRecord; closed: string[]; errors: string[] } | { error: string } {
  const summary = a.summary.trim();
  if (!summary) return { error: "--summary is required: what was done (and how it was verified)" };
  const issues = [...new Set((a.issues ?? []).map((i) => i.trim().toUpperCase()).filter(Boolean))];
  const bad = issues.find((i) => !/^[A-Z][A-Z0-9]*-\d+$/.test(i));
  if (bad) return { error: `issue id ${bad} is not PROJECT-N` };
  const result = a.result ?? "ok";
  if (!["ok", "failed", "abandoned"].includes(result)) return { error: `--result ${result}: ok|failed|abandoned` };
  const job = (a.job ?? "adhoc").trim() || "adhoc";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(job)) return { error: `--job ${job}: lowercase [a-z0-9-]` };
  const ask = a.ask?.trim() ?? "";
  if (ask && result !== "ok") return { error: "--ask hands work to the follow-up job: only with --result ok" };
  const fact = ask ? "handed_off" : a.release ? "released" : a.commit ? "merged" : a.pr_url ? "pr_open" : "done";
  const started = a.started_at ?? a.ended_at ?? now;
  const ended = a.ended_at ?? now;
  if (ended < started) return { error: "--ended is before --started" };
  const id = adhocRunId(s.product, started, a.key);
  const record: RunRecord = {
    run_id: id,
    product: s.product,
    job,
    kind: "adhoc",
    host: s.host,
    model: null,
    status: result,
    outcome: a.outcome?.trim() || (result === "ok" ? fact : "failed"),
    detail: `recorded by ${a.actor?.trim() || "unknown"}`.slice(0, 200),
    started_at: started,
    ended_at: ended,
    timeout_s: 0,
    sessions: 0,
    turns: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0,
    pr_url: a.pr_url ?? null,
    issues,
    phases: {},
    summary: summary.slice(0, 300),
    action: ask.slice(0, 2000),
    commit: a.commit ?? null,
    release: a.release ?? null,
    ...(ask ? { handoff: "followup" } : {}),
    // Decision layer (`security.md` rule 5): recorded from inside an agent run (`KIT_RUN_ID` of the session), the ask
    // carries that run's trust, so a run fed by outsiders' text cannot launder its ask into an operator task.
    ...(insideRun(ledger, a.env ?? process.env) ?? {}),
  };
  ledger.upsertRun(record);
  queueRunEvent(ledger, s, record);
  const state: IssueState | "none" =
    a.issueState ??
    (result !== "ok" ? "none" : a.release ? "released" : a.commit ? "fixed" : a.pr_url ? "pr_open" : "none");
  if (state !== "none")
    for (const issue of issues)
      queueTransition(ledger, s, record, issue, state, {
        pr_url: record.pr_url,
        commit: record.commit,
        release: record.release,
        note: `${summary.slice(0, 200)} (adhoc run ${id}${a.actor ? `, ${a.actor}` : ""})`,
        force: true,
      });
  const closed: string[] = [];
  const errors: string[] = [];
  for (const runId of a.settles ?? []) {
    const c = closeDecision(ledger, s, runId, summary, ended, a.remote?.[runId]);
    if ("error" in c) errors.push(`${runId}: ${c.error}`);
    else closed.push(runId);
  }
  return { record, closed, errors };
}

async function sendRunEvent(s: Settings, payload: string, env: Record<string, string | undefined>): Promise<Outcome> {
  const key = env[s.watch.keyEnv];
  if (!s.watch.url || !key) return { ok: false, permanent: false, error: `watch: ${s.watch.keyEnv} or url not set` };
  const res = await fetch(`${s.watch.url.replace(/\/+$/, "")}/v1/batch`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: payload,
    signal: AbortSignal.timeout(20_000),
  });
  return fromStatus(res.status, await res.text());
}

export { checkInSlug };

/**
 * Dead-man check-in of a scheduled job: every start sends ONE `ok` check-in to watch (monitor per product + job,
 * schedule from the job's), whatever the outcome; held and skipped starts included. A job whose scheduler stops
 * firing then misses its slot, watch opens one `missed` issue and its owner alert sends one message. Failed runs are
 * reported by the runner itself, so the check-in never says `error` (that would alert twice). Production runner
 * only (same rule as `queueRunEvent`), best effort: never queued in the outbox (a check-in hours late is worthless),
 * but a watch that is restarting (network error, 5xx, 429) gets `CHECKIN_RETRY_MS` more tries: one lost check-in
 * during a 10 s watch restart left pilotfuel's 6-hourly bugfix `missed` on the Hub for 2 h although it ran on time.
 */
export const CHECKIN_RETRY_MS = [5_000, 20_000, 60_000];

export async function sendCheckIn(
  s: Settings,
  job: Job,
  r: { status: string; outcome: string },
  env: Record<string, string | undefined>,
  now = Date.now(),
  retryMs: readonly number[] = CHECKIN_RETRY_MS,
): Promise<boolean> {
  // a job with its own check-in project (`job.watch`) sends with that project's key (the key decides the project)
  const key = env[job.watch?.keyEnv ?? s.watch.keyEnv];
  if (!job.schedule || !s.watch.url || !key || s.environment !== "production" || s.watch.eventsOff) return false;
  const item = {
    type: "check_in",
    monitor_slug: checkInSlug(s, job.id),
    status: "ok",
    ts: new Date(now).toISOString(),
    message: `${r.status}/${r.outcome}`.slice(0, 200),
    environment: "production",
    // the same config `autopilot monitors` registers whenever the schedule is (re)installed (monitors.ts)
    monitor_config: monitorConfig(job, queueMin(s, job.id, now)),
  };
  const url = `${s.watch.url.replace(/\/+$/, "")}/v1/batch`;
  const body = JSON.stringify({ items: [item] });
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (res?.ok) return true;
    // a 4xx (bad key, refused item) will not get better by asking again
    const transient = !res || res.status >= 500 || res.status === 429 || res.status === 408;
    const wait = retryMs[attempt];
    if (!transient || wait === undefined) return false;
    await Bun.sleep(wait);
  }
}

/** The product's job list as the hub shows it: the `autopilot.jobs` event props (kit.config is the source). */
export function jobsInventory(s: Settings, paused: boolean) {
  return {
    product: s.product,
    host: s.host,
    paused,
    daily_budget_usd: s.dailyBudgetUsd,
    jobs: s.jobs.map((j) => ({
      id: j.id,
      kind: j.kind,
      schedule: j.schedule,
      cron: j.schedule ? toCron(j.schedule) : null,
      merge: j.merge,
      gate: j.gate,
      precheck: j.precheck ? j.precheck.slice(0, 200) : null,
      source: j.source,
      deploy: !!j.deploy,
      max_budget_usd: j.maxBudgetUsd,
      max_turns: j.maxTurns,
      timeout_min: j.timeoutMin,
      model: j.model,
    })),
  };
}

/**
 * Job inventory for the hub's Autopilot page: one `autopilot.jobs` watch event whenever the product's job list,
 * schedules, policies or pause state changed, and at least once a day (so a missing product means a dead runner).
 * Deterministic, zero tokens; production runner only, best effort, sent at once (same rules as the check-in). The
 * last sent hash lives in `<state>/jobs/<product>.json`; it is written only after watch accepted the event.
 */
export async function sendJobsInventory(
  s: Settings,
  paused: boolean,
  env: Record<string, string | undefined>,
  now = Date.now(),
): Promise<boolean> {
  const key = env[s.watch.keyEnv];
  if (!s.watch.url || !key || s.environment !== "production" || s.watch.eventsOff) return false;
  const props = jobsInventory(s, paused);
  const hash = createHash("sha256").update(JSON.stringify(props)).digest("hex").slice(0, 16);
  const file = join(s.stateDir, "jobs", `${s.product}.json`);
  const last = (() => {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as { hash?: string; at?: number };
    } catch {
      return {};
    }
  })();
  if (last.hash === hash && now - (last.at ?? 0) < 24 * 3600_000) return false;
  const item = {
    type: "event",
    uuid: uuidOf(`${s.product}:autopilot.jobs:${hash}:${now}`),
    name: "autopilot.jobs",
    distinct_id: s.product,
    ts: new Date(now).toISOString(),
    environment: "production",
    props: { ...props, hash },
  };
  const res = await fetch(`${s.watch.url.replace(/\/+$/, "")}/v1/batch`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ items: [item] }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!res?.ok) return false;
  writeAtomic(file, JSON.stringify({ hash, at: now }));
  return true;
}

async function sendCashbook(s: Settings, payload: string, env: Record<string, string | undefined>): Promise<Outcome> {
  const secret = env[s.cashbook.secretEnv];
  if (!s.cashbook.url || !secret)
    return { ok: false, permanent: false, error: `cashbook: ${s.cashbook.secretEnv} or url not set` };
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(18).toString("base64url");
  const digest = createHash("sha256").update(payload).digest("hex");
  const sig = createHmac("sha256", secret).update(`${s.cashbook.client}.${ts}.${nonce}.${digest}`).digest("hex");
  const res = await fetch(`${s.cashbook.url.replace(/\/+$/, "")}/v1/op`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-spend-client": s.cashbook.client,
      "x-spend-timestamp": ts,
      "x-spend-nonce": nonce,
      "x-spend-signature": sig,
    },
    body: payload,
    signal: AbortSignal.timeout(20_000),
  });
  return fromStatus(res.status, await res.text());
}

async function sendWatch(watch: WatchClient | null, payload: string): Promise<Outcome> {
  if (!watch) return { ok: false, permanent: false, error: "watch: url or write token not set" };
  const p = JSON.parse(payload) as { issue: string; body?: Record<string, unknown>; resolve?: { note: string } };
  if (p.resolve) {
    const r = await watch.resolve(p.issue, p.resolve.note);
    return fromStatus(r.status, r.body);
  }
  const body = p.body ?? {};
  const r = await watch.work(p.issue, body);
  // a fix Watch's state machine refuses from the current state (blocked -> fixed): walk the missing steps once
  const refused = r.status === 409 ? rejectedTransition(r.body) : null;
  const bridge = refused ? bridgeOf(refused[0], refused[1]) : null;
  if (!refused || !bridge) return fromStatus(r.status, r.body);
  if (bridge === "done") return { ok: true };
  for (const state of bridge) {
    const note = `on the way to ${refused[1]} (was ${refused[0]}): ${String(body.note ?? "")}`.slice(0, 4000);
    const step = await watch.work(p.issue, { state, actor: body.actor, note, ...(body.force ? { force: true } : {}) });
    if (step.status < 200 || step.status >= 300) return fromStatus(step.status, `${state} step: ${step.body}`);
  }
  const again = await watch.work(p.issue, body);
  return fromStatus(again.status, again.body);
}

/**
 * A flush as one CLI word plus the refused rows: a rejected row is never retried, so it is named with Watch's reason
 * and the command fails (it used to read "queued", and a refused fix looked delivered).
 */
export function deliverySummary(d: FlushResult): { sent: string; refused: string[] } {
  const refused = d.errors.filter((e) => e.includes(": rejected: "));
  const sent = d.rejected
    ? `REJECTED ${d.rejected}${d.failed ? `, ${d.failed} queued` : ""}`
    : d.failed
      ? `queued (${d.failed} not delivered yet)`
      : "sent";
  return { sent, refused };
}

/**
 * Send everything that is due. Rows of one issue go in the order they were queued: after a failure, and while an
 * earlier row of the issue backs off, the later ones wait.
 */
export async function flushOutbox(
  ledger: Ledger,
  s: Settings,
  env: Record<string, string | undefined> = process.env,
  now = Date.now(),
): Promise<FlushResult> {
  const out: FlushResult = { delivered: 0, failed: 0, rejected: 0, left: 0, errors: [] };
  const watch = watchClient(s, env);
  const blocked = new Set<string>();
  const held = ledger.heldGroups(now, s.product);
  for (const row of ledger.pending(now, 200, s.product)) {
    const group = groupOf(row);
    if (group && (blocked.has(group) || (held.get(group) ?? Number.POSITIVE_INFINITY) < row.seq)) continue;
    let res: Outcome;
    try {
      res =
        row.target === "watch"
          ? await sendWatch(watch, row.payload)
          : row.target === "watch-event"
            ? await sendRunEvent(s, row.payload, env)
            : await sendCashbook(s, row.payload, env);
    } catch (e) {
      res = { ok: false, permanent: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (res.ok) {
      ledger.mark(row.id, "ok", "", now);
      out.delivered += 1;
    } else if (res.permanent) {
      ledger.mark(row.id, "rejected", res.error, now);
      out.rejected += 1;
      out.errors.push(`${row.id}: rejected: ${res.error}`);
    } else {
      ledger.mark(row.id, "retry", res.error, now);
      if (group) blocked.add(group);
      out.failed += 1;
      out.errors.push(`${row.id}: ${res.error}`);
    }
  }
  out.left = ledger.backlog(s.product);
  ledger.exportJson(join(s.stateDir, "export", "runs.json"), now - 35 * 86400_000);
  return out;
}

function groupOf(row: OutboxRow): string | null {
  if (row.target !== "watch") return null;
  return (JSON.parse(row.payload) as { group?: string }).group ?? null;
}
