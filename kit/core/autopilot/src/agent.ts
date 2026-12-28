import { rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { productKitCommand } from "../../gates/src/pin.ts";
import { tagAction } from "./asks.ts";
import { ideaId } from "./ideas.ts";
import { CHECK_MAX_MS } from "./signal.ts";
import { ownFolder, ownRead, ownWrite } from "./trust/own-fs.ts";
import type { DatedCheck, Exec, Job, RunRecord, Settings } from "./types.ts";
import { render, scrub, shell, tail } from "./util.ts";

/**
 * The agent-driver seam. The runner knows nothing about the agent tool: it fills `autopilot.agent.command` and
 * runs it once in the worktree. The agent host owns sessions, context, accounts, rate limits and retries.
 * Contract of a driver command: read the prompt (file or stdin), work in the current directory, exit 0 when the
 * agent finished and non-zero otherwise; optionally write usage JSON to `{usage_file}`.
 */
export interface Usage {
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  cost_known: boolean;
  model: string | null;
}

export function driverLimits(command: string): { time: true; turns: boolean; usd: boolean } {
  return { time: true, turns: command.includes("{max_turns}"), usd: command.includes("{max_budget_usd}") };
}

export interface AgentRun {
  code: number;
  /** Last lines of the agent's output: kept in the run's detail file, never sent. */
  output: string;
  usage: Usage | null;
  /** Why this session counts as a model-quota stop (`exit <code>`, `json <field>`, `phrase`), or null. */
  quota: string | null;
  /** The host lost the session (its own connection dropped, outcome unknown): not a failure of the job's work. */
  lost: boolean;
  /** A boxed session's quota stop: the pause file of its relay credential (default `<state>/QUOTA`, machine-wide) */
  quotaFile?: string;
  /** ...and until when (ms; default `quotaPauseMin` from now) */
  quotaUntil?: number | null;
}

/** Names agent hosts use for the same numbers. A nested `usage` object is read too. */
const ALIASES: Record<keyof Omit<Usage, "model" | "cost_known">, string[]> = {
  turns: ["turns", "num_turns", "api_calls"],
  input_tokens: ["input_tokens"],
  output_tokens: ["output_tokens"],
  cache_read_tokens: ["cache_read_tokens", "cache_read_input_tokens"],
  cache_write_tokens: ["cache_write_tokens", "cache_creation_input_tokens"],
  cost_usd: ["cost_usd", "total_cost_usd", "estimated_cost_usd"],
};

const modelId = (v: string | null): string | null => (v && /^[\w.:/@[\]-]{1,100}$/.test(v) ? v : null);

export function parseUsage(text: string): Usage | null {
  let j: Record<string, unknown>;
  try {
    const top = JSON.parse(text) as Record<string, unknown>;
    j = { ...(typeof top.usage === "object" ? (top.usage as Record<string, unknown>) : {}), ...top };
  } catch {
    return null;
  }
  const num = (keys: string[]) => Number(keys.map((k) => j[k]).find((v) => typeof v === "number") ?? 0);
  return {
    turns: num(ALIASES.turns),
    input_tokens: num(ALIASES.input_tokens),
    output_tokens: num(ALIASES.output_tokens),
    cache_read_tokens: num(ALIASES.cache_read_tokens),
    cache_write_tokens: num(ALIASES.cache_write_tokens),
    cost_usd: num(ALIASES.cost_usd),
    cost_known: ALIASES.cost_usd.some((key) => typeof j[key] === "number"),
    // A host that reports per-model usage (`modelUsage: { <model>: {...} }`) names the model only as a key. The
    // usage file is written inside the session's tree: only a model-id shape reaches the ledger and Watch.
    model: modelId(
      typeof j.model === "string"
        ? j.model
        : typeof j.modelUsage === "object" && j.modelUsage
          ? (Object.keys(j.modelUsage)[0] ?? null)
          : null,
    ),
  };
}

export interface AgentCall {
  dir: string;
  runId: string;
  job: Job;
  prompt: string;
  maxTurns: number;
  timeoutS: number;
  /** extra environment of this session (a read-only research session gets git without the host's credentials) */
  env?: Record<string, string>;
  /** the filled agent command -> the line actually run (a research session runs it inside its sandbox) */
  wrap?: (command: string) => string;
}

/** The command the driver would run, with every placeholder filled. Throws when no driver is configured. */
export function agentCommand(s: Settings, c: AgentCall, files: { prompt: string; usage: string }): string {
  if (!s.agent.command)
    throw new Error("autopilot.agent.command is not set in kit.config (skill kit-agent-host has the drivers)");
  return render(s.agent.command, {
    prompt_file: files.prompt,
    usage_file: files.usage,
    max_turns: c.maxTurns,
    timeout_s: c.timeoutS,
    max_budget_usd: c.job.maxBudgetUsd,
    model: c.job.model,
    effort: c.job.effort,
    run_id: c.runId,
    job: c.job.id,
    product: s.product,
    profile: s.agent.profile,
    toolsets: c.job.toolsets.join(","),
  });
}

/**
 * Why a session may run with the host's full default profile: the command passes neither `{profile}` nor
 * `{toolsets}` (nor reads `KIT_AGENT_PROFILE` / `KIT_AGENT_TOOLSETS`). Empty when the lean profile reaches the host.
 */
export function leanProfileGap(s: Settings): string {
  const cmd = s.agent.command ?? "";
  if (/\{(profile|toolsets)\}|KIT_AGENT_(PROFILE|TOOLSETS)/.test(cmd)) return "";
  return "agent command passes neither {profile} nor {toolsets}: the host may load every tool, memory and skill each turn";
}

/**
 * The host stopped because the model account is out of quota (rate limit, usage cap). Not a failure of the job:
 * the runner pauses agent starts on this machine for a while instead of failing every job in turn.
 */
const QUOTA =
  /(api|status|http|error)\W{0,3}[^\n]{0,20}\b429\b|\b429 too many|rate_limit_error|rate limit(ed)? (reached|exceeded)|usage limit|hit your (\d+-hour |weekly |daily )?limit|quota (exceeded|exhausted)|insufficient_quota|all accounts (are )?(exhausted|limited)/i;
/** Only the end of the output counts: a failing test that mentions a limit earlier is not a quota stop. */
export const isQuota = (output: string): boolean => QUOTA.test(output.split("\n").slice(-15).join("\n"));

/**
 * The agent host lost the session before it ended (Hermes: "Gateway disconnected; turn outcome is unknown", or
 * "Error: session_replay_gap" when a loaded host detached the driver's event stream and its resume failed while the
 * turn ran on). The job's work did not fail: an urgent issue it claimed is given back so the next run takes it again.
 */
const LOST = /gateway disconnected|turn outcome is unknown|session_replay_gap/i;
// The runner then waits for the turn at the host (`awaitLostTurn`): it usually goes on and finishes there.
export const isLost = (output: string): boolean => LOST.test(output.split("\n").slice(-15).join("\n"));

/** Provider-wall reasons agent hosts write in their JSON result (Hermes `failure_reason`); overload is not quota. */
const QUOTA_REASONS = new Set([
  "rate_limit",
  "upstream_rate_limit",
  "billing",
  "rate_limit_error",
  "insufficient_quota",
]);
const jsonQuota = (text: string): string | null => {
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  const err = (typeof j.error === "object" && j.error ? j.error : {}) as Record<string, unknown>;
  if (j.api_error_status === 429 || j.status === 429) return "json status 429";
  for (const [k, v] of [
    ["failure_reason", j.failure_reason],
    ["error.type", err.type],
  ] as const)
    if (typeof v === "string" && QUOTA_REASONS.has(v)) return `json ${k} ${v}`;
  return null;
};

/**
 * Structured signals first, phrases last: an exit code the host reserves for a rate-limit stop
 * (`autopilot.agent.quotaExitCodes`, default `[75]`), then a JSON result (the usage file, or the last JSON line the
 * command printed), then the phrase match on the end of the output. Only for a session that did not exit 0.
 */
export function quotaSignal(
  r: { code: number; stdout: string; output: string; usage: string },
  codes: number[],
): string | null {
  if (r.code === 0) return null;
  if (codes.includes(r.code)) return `exit ${r.code}`;
  const last =
    r.stdout
      .trim()
      .split("\n")
      .reverse()
      .find((l) => l.trim().startsWith("{")) ?? "";
  return jsonQuota(r.usage) ?? jsonQuota(last.trim()) ?? (isQuota(r.output) ? "phrase" : null);
}

/** Prefix of the one retry after a lost connection whose turn ended without a result. */
export const LOST_RETRY_NOTE =
  "> The previous agent session of this run lost its connection to the agent host and its turn ended without " +
  "`.autopilot/result.json`. Continue from the worktree as it is now (keep commits and edits that are already " +
  "there, do not redo them), finish the job and write the result file.\n\n";

/** What a turn left in the worktree: HEAD, the status lines and the newest mtime of every changed path. */
async function treeMark(exec: Exec, dir: string): Promise<string> {
  const head = await exec(["git", "rev-parse", "HEAD"], { cwd: dir, timeoutS: 30 });
  const st = await exec(["git", "status", "--porcelain=v1", "-uall", "-z"], { cwd: dir, timeoutS: 60 });
  let newest = 0;
  for (const entry of st.stdout.split("\0")) {
    const path = entry.slice(3);
    if (!path) continue;
    try {
      newest = Math.max(newest, statSync(join(dir, path)).mtimeMs);
    } catch {
      // removed meanwhile: the status line itself records it
    }
  }
  return `${head.stdout.trim()}\n${st.stdout}\n${newest}`;
}

export type LostTurn = "finished" | "ended" | "deadline";

/**
 * After a lost connection: wait for the host's turn to end. `finished` = it wrote a fresh `.autopilot/result.json`
 * and the worktree then stayed still for `settleS`; `ended` = nothing changed in the worktree for `quietS` without
 * a fresh result (the turn died or never ran); `deadline` = still changing at the run's hard stop.
 */
export async function awaitLostTurn(
  exec: Exec,
  dir: string,
  o: { since: number; quietS: number; deadline: number; sleep?: (ms: number) => Promise<void> },
): Promise<LostTurn> {
  const sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  const settleS = Math.min(60, o.quietS);
  const pollMs = Math.max(250, Math.min(15_000, (settleS * 1000) / 4));
  const result = join(dir, ".autopilot", "result.json");
  let mark = await treeMark(exec, dir);
  let stillSince = Date.now();
  for (;;) {
    if (Date.now() >= o.deadline) return "deadline";
    await sleep(pollMs);
    const next = await treeMark(exec, dir);
    if (next !== mark) {
      mark = next;
      stillSince = Date.now();
      continue;
    }
    const still = (Date.now() - stillSince) / 1000;
    let fresh = false;
    try {
      fresh = statSync(result).mtimeMs >= o.since;
    } catch {
      fresh = false;
    }
    if (fresh && still >= settleS) return "finished";
    if (still >= o.quietS) return "ended";
  }
}

/** One agent session through the configured driver. The runner's own timeout is the last resort (exit 124). */
export async function runAgent(s: Settings, exec: Exec, c: AgentCall): Promise<AgentRun> {
  // the runner's own folder and files, never through a link the tree carries (security.md rule 11)
  const dir = ownFolder(c.dir, ".autopilot");
  const files = { prompt: join(dir, "prompt.md"), usage: join(dir, "usage.json") };
  ownWrite(files.prompt, c.prompt);
  rmSync(files.usage, { force: true });
  const command = agentCommand(s, c, files);
  // unboxed: a driver the tree lacks (thin vendoring) is the pinned revision's; boxed: the box binds the runner's own
  const r = await exec(shell(c.wrap ? c.wrap(command) : productKitCommand(command, process.env, c.dir)), {
    cwd: c.dir,
    env: {
      ...s.agent.env,
      KIT_RUN_ID: c.runId,
      KIT_PRODUCT: s.product,
      KIT_JOB: c.job.id,
      KIT_AGENT_PROFILE: s.agent.profile ?? "",
      KIT_AGENT_TOOLSETS: c.job.toolsets.join(","),
      // only the caller that really started the session inside an OS sandbox says so (decision layer, security.md);
      // a value left in the runner's or the product's env must not relax the driver
      KIT_RUN_SANDBOXED: "",
      // the session edits and tests its tree (vendored Kit included): the dispatcher's pin is for the runner's own code.
      // KIT_HOME stays readable (the pinned revision's docs and skills; thin vendoring has no copy in the tree): without
      // KIT_PIN nothing resolves Kit code through it, `kit/core/config/bin/kit.ts` launches the pin itself.
      KIT_PIN: "",
      KIT_HOME: process.env.KIT_PIN ? (process.env.KIT_HOME ?? "") : "",
      ...c.env,
    },
    // The host gets `{timeout_s}` and should stop first; this margin is the runner's hard stop of the whole tree.
    timeoutS: c.timeoutS + Math.min(60, Math.ceil(c.timeoutS / 10)),
    stdin: c.prompt,
    // nothing the session started outlives it (a leftover job could rewrite git config after the runner checked it)
    reap: true,
  });
  const usage = ownRead(files.usage) ?? "";
  const output = scrub(tail(`${r.stdout}\n${r.stderr}`, 60, 6000));
  return {
    code: r.code,
    output,
    usage: usage ? parseUsage(usage) : null,
    quota: quotaSignal({ code: r.code, stdout: r.stdout, output, usage }, s.agent.quotaExitCodes),
    lost: r.code !== 0 && isLost(output),
  };
}

/**
 * What the agent may tell the owner: two fields, read from `.autopilot/result.json`. Stored whole (the ledger, run
 * file and hub keep the full ask; `RESULT_MAX` only stops a runaway file); only the chat line is shortened (`compose`).
 */
export const RESULT_MAX = 4000;

export function readResult(dir: string): { summary: string; action: string } {
  const one = (v: unknown, max: number) =>
    typeof v === "string" ? scrub(v).replace(/\s+/g, " ").trim().slice(0, max) : "";
  try {
    const j = JSON.parse(ownRead(join(dir, ".autopilot", "result.json")) ?? "") as Record<string, unknown>;
    // `needs: "owner(money)"` (or the tag inside `action`) marks the only asks that wait for the owner (`asks.ts`)
    return { summary: one(j.summary, RESULT_MAX), action: tagAction(one(j.action, RESULT_MAX), j.needs) };
  } catch {
    return { summary: "", action: "" };
  }
}

/** The own idea a feature session started building (result.json `idea`, an issue-book id; `ideas.ts`), else null. */
export function readIdea(dir: string): string | null {
  try {
    return ideaId((JSON.parse(ownRead(join(dir, ".autopilot", "result.json")) ?? "") as Record<string, unknown>).idea);
  } catch {
    return null;
  }
}

/** An issue id as watch prints it (`APP-76`). */
const ISSUE_ID = /^[A-Z][A-Z0-9]*-\d+$/;

/**
 * Issues the agent closes without a code change (result.json `resolve: [{ id, note }]`): not reproducible, or a
 * one-off of an incident already fixed, with the evidence in `note` (the job succeeded since, no new events since the
 * fix). An entry without an id or a note is dropped. The runner resolves them in watch, which reopens on recurrence.
 */
export function readResolve(dir: string): { id: string; note: string }[] {
  return issueNotes(dir, "resolve");
}

/**
 * Issues the agent leaves open but judged not ours and harmless (result.json `external: [{ id, note,
 * failed_user_action: false }]`). Only an explicit `false` counts: an outside cause that still broke something for a
 * user (a provider without credit) stays an open problem.
 */
export function readExternal(dir: string): { id: string; note: string }[] {
  return issueNotes(dir, "external", (r) => r.failed_user_action === false);
}

function issueNotes(
  dir: string,
  key: "resolve" | "external",
  want: (r: Record<string, unknown>) => boolean = () => true,
): { id: string; note: string }[] {
  try {
    const j = JSON.parse(ownRead(join(dir, ".autopilot", "result.json")) ?? "") as Record<string, unknown>;
    const list = j[key];
    if (!Array.isArray(list)) return [];
    const out = new Map<string, string>();
    for (const r of list as Record<string, unknown>[]) {
      if (!r || !want(r)) continue;
      const id = typeof r?.id === "string" ? r.id.trim().toUpperCase() : "";
      const note = typeof r?.note === "string" ? scrub(r.note).replace(/\s+/g, " ").trim().slice(0, 500) : "";
      if (ISSUE_ID.test(id) && note) out.set(id, note);
    }
    return [...out].map(([id, note]) => ({ id, note }));
  } catch {
    return [];
  }
}

/** result.json `feedback` as written (checked by `feedback-settle.ts` after the run); undefined = none. */
export function readFeedback(dir: string, key: "feedback" | "requests" = "feedback"): unknown {
  try {
    return (JSON.parse(ownRead(join(dir, ".autopilot", "result.json")) ?? "") as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** result.json `waits: [{ issue, until, note }]`: entries without an issue, a reason or a time within 14 days are dropped. */
function readWaits(v: unknown, now: number): DatedCheck[] {
  if (!Array.isArray(v)) return [];
  const out = new Map<string, DatedCheck>();
  for (const w of v as Record<string, unknown>[]) {
    const issue = typeof w?.issue === "string" ? w.issue.trim().toUpperCase() : "";
    const at = typeof w?.until === "string" ? Date.parse(w.until) : Number.NaN;
    const note = typeof w?.note === "string" ? scrub(w.note).replace(/\s+/g, " ").trim().slice(0, 500) : "";
    if (ISSUE_ID.test(issue) && note && at > now && at <= now + CHECK_MAX_MS)
      out.set(issue, { issue, until: new Date(at).toISOString(), note });
  }
  return [...out.values()].slice(0, 5);
}

/**
 * A follow-up run's extra result fields: `done` (task run ids it settled), `rerun` (job ids to start again) and `waits`
 * (issues that wait for a dated check).
 */
export function readFollowup(dir: string, now = Date.now()): NonNullable<RunRecord["followup"]> {
  const ids = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && /^[\w.-]{1,80}$/.test(x)) : null;
  try {
    const j = JSON.parse(ownRead(join(dir, ".autopilot", "result.json")) ?? "") as Record<string, unknown>;
    const waits = readWaits(j.waits, now);
    return { done: ids(j.done), rerun: ids(j.rerun) ?? [], ...(waits.length ? { waits } : {}) };
  } catch {
    return { done: null, rerun: [] };
  }
}

/** What a `support-research` session found (`.autopilot/answer.json`): the reply for the user, how sure it is, where
 * it comes from, follow-up actions for the responder (bug / feature) and a generalized Q&A to learn from. */
export interface ResearchAnswer {
  answer: string;
  language: string;
  confidence: number;
  citations: string[];
  findings: string;
  draft: string;
  /** a hand-over because the question is a team decision: money | legal | identity | destructive | angry, else "" */
  risk: string;
  actions: { type: "bug" | "feature"; title: string; body: string }[];
  learned: { q: string; a: string } | null;
}

/** The answer file, checked and bounded; null when it is missing or has no usable shape. */
export function readAnswer(dir: string): ResearchAnswer | null {
  // the answer reaches a visitor and the desk: every field is redacted like any other agent output
  const str = (v: unknown, max: number) => (typeof v === "string" ? scrub(v).trim().slice(0, max) : "");
  try {
    const j = JSON.parse(ownRead(join(dir, ".autopilot", "answer.json")) ?? "") as Record<string, unknown>;
    if (!j || typeof j !== "object") return null;
    const c = Number(j.confidence);
    const actions = (Array.isArray(j.actions) ? j.actions : [])
      .filter((a): a is Record<string, unknown> => !!a && typeof a === "object")
      .map(
        (a) =>
          ({
            type: a.type === "feature" ? "feature" : "bug",
            title: str(a.title, 160),
            body: str(a.body, 1500),
          }) as const,
      )
      .filter((a) => a.title)
      .slice(0, 2);
    const l = j.learned as Record<string, unknown> | null | undefined;
    const learned =
      l && typeof l === "object" && str(l.q, 300) && str(l.a, 1500) ? { q: str(l.q, 300), a: str(l.a, 1500) } : null;
    return {
      answer: str(j.answer, 2000),
      language: str(j.language, 20),
      confidence: Number.isFinite(c) ? Math.max(0, Math.min(1, c)) : 0,
      citations: (Array.isArray(j.citations) ? j.citations : [])
        .filter((x): x is string => typeof x === "string")
        .map((x) => scrub(x).trim().slice(0, 200))
        .filter(Boolean)
        .slice(0, 10),
      findings: str(j.findings, 1200),
      draft: str(j.draft, 2000),
      risk: ["money", "legal", "identity", "destructive", "angry"].includes(str(j.risk, 20)) ? str(j.risk, 20) : "",
      actions,
      learned,
    };
  } catch {
    return null;
  }
}
