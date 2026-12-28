import { gateClass, kitCommandPath } from "../../gates/src/pin.ts";
import { briefedReports, type GivenReport } from "./feedback-settle.ts";
import { briefingText, trustedRun } from "./trust/briefing.ts";
import { briefingIssueIds } from "./trust/issue-scope.ts";
import type { Exec, Settings } from "./types.ts";
import { shell, shellQuote, tail } from "./util.ts";

/** Calls to the kit CLI by its contract: one JSON object `{status, reason, data, next}` on stdout, exit codes 0-5. */
export interface KitResult {
  code: number;
  status: "ok" | "action_required" | "error";
  reason: string;
  data: Record<string, unknown>;
  raw: string;
  /** The command printed no result JSON; `exit` is then its own exit code (`code` turns a 0 into 1). */
  noJson?: boolean;
  exit?: number;
}

/**
 * The result object on stdout: the LAST line that parses as a JSON object with a `status`, so a progress line or a
 * build-queue note printed before it never breaks the call. A pretty-printed object (older CLI) is read as a whole.
 */
export function lastJson(raw: string): Partial<KitResult> | null {
  const lines = raw.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim() ?? "";
    if (!line.startsWith("{")) continue;
    try {
      const j = JSON.parse(line) as unknown;
      if (j && typeof j === "object" && !Array.isArray(j) && "status" in j) return j as Partial<KitResult>;
    } catch {}
  }
  const start = raw.lastIndexOf("\n{") >= 0 ? raw.lastIndexOf("\n{") + 1 : raw.indexOf("{");
  if (start < 0) return null;
  try {
    const j = JSON.parse(raw.slice(start)) as unknown;
    return j && typeof j === "object" && !Array.isArray(j) ? (j as Partial<KitResult>) : null;
  } catch {
    return null;
  }
}

export const KIT_COMMAND_TIMEOUT_S = 3600;

export async function kit(
  s: Settings,
  exec: Exec,
  cwd: string,
  args: string,
  timeoutS = KIT_COMMAND_TIMEOUT_S,
  env?: Record<string, string>,
): Promise<KitResult> {
  // a pinned run calls the CLI of its pinned revision (`KIT_HOME`), not the checkout's vendored copy
  const r = await exec(shell(`${kitCommandPath(s.kitCommand)} ${args} --json`), {
    cwd,
    timeoutS,
    ...(env ? { env } : {}),
  });
  const raw = r.stdout.trim();
  const j = lastJson(raw);
  if (j)
    return {
      code: r.code,
      status: j.status ?? (r.code === 0 ? "ok" : "error"),
      reason: j.reason ?? "",
      data: j.data ?? {},
      raw,
    };
  const reason = `kit ${args}: exit ${r.code}, no JSON on stdout: ${tail(r.stderr || raw, 5, 400)}`;
  return { code: r.code === 0 ? 1 : r.code, status: "error", reason, data: {}, raw, noJson: true, exit: r.code };
}

/** Room for up to 7 kB of user reports (`context-feedback.ts`) next to the other sections. */
const BRIEFING_CHARS = 16_000;

/**
 * Deterministic briefing for the job (0 tokens to produce). A missing briefing never stops the run. `trust` = the
 * run's trust: a run of operator/internal trust gets outsiders' text (feedback, error titles) as counts only
 * (`trust/briefing.ts`, standard `security.md` rule 14). `ids`: the Watch issues it listed, `reports`: the user reports
 * it gave in full (rule 17; none for a trusted run: it never saw their text). `unread`: the sources that did not answer.
 */
export async function briefingOf(
  s: Settings,
  exec: Exec,
  cwd: string,
  job: string,
  trust?: string,
): Promise<{ text: string; ids: string[]; reports: GivenReport[]; unread: string[] }> {
  const r = await kit(s, exec, cwd, `context --job ${job}`, 120);
  // the reason is the CLI's output tail: never text for an operator/internal run
  if (r.code !== 0)
    return {
      text: trustedRun(trust)
        ? `(briefing unavailable: exit ${r.code})`
        : `(briefing unavailable: ${r.reason || `exit ${r.code}`})`,
      ids: [],
      reports: [],
      unread: ["the whole briefing"],
    };
  const text = briefingText(r.data, trust);
  return {
    text: text.length > BRIEFING_CHARS ? `${text.slice(0, BRIEFING_CHARS)}\n(briefing cut at 16 kB)` : text,
    ids: briefingIssueIds(r.data),
    reports: trustedRun(trust)
      ? []
      : briefedReports(r.data).filter((x) => text.slice(0, BRIEFING_CHARS).includes(x.id)),
    unread: unreadSources(r.data),
  };
}

/** Provider ids of the briefing that exist for this product but gave nothing (an error, a timeout, a refused login). */
export function unreadSources(data: Record<string, unknown>): string[] {
  const providers = (data.providers ?? {}) as Record<string, { available?: boolean; reason?: string } | null>;
  return Object.entries(providers)
    .filter(([id, p]) => /^[A-Za-z0-9_.-]{1,60}$/.test(id) && p?.available === false)
    .filter(([, p]) => !/not configured|not installed/.test(p?.reason ?? ""))
    .map(([id]) => id);
}

export async function briefing(s: Settings, exec: Exec, cwd: string, job: string, trust?: string): Promise<string> {
  return (await briefingOf(s, exec, cwd, job, trust)).text;
}

/**
 * Release preflight (`kit doctor release --job <id>`, docs/standards/release-contract.md): what the release needs from
 * this machine (credentials, git dir ownership, tools on PATH, temp dir, disk, the main checkout). Run before the
 * merge, so an environment gap leaves the PR open instead of a merged change that cannot ship. A kit CLI without the
 * subcommand (older vendored kit) passes: the check is advisory until the product updates.
 */
export async function releasePreflight(
  s: Settings,
  exec: Exec,
  cwd: string,
  job: string,
): Promise<{ ok: boolean; reason: string }> {
  const r = await kit(s, exec, cwd, `doctor release --job ${job}`, 180);
  if (r.code === 0 && r.status !== "error") return { ok: true, reason: "" };
  // An older CLI rejects the positional / option: not a machine problem.
  if (/unknown option|unknown command|no JSON on stdout/.test(r.reason) && !Array.isArray(r.data.findings))
    return { ok: true, reason: "" };
  return { ok: false, reason: r.reason || `kit doctor release: exit ${r.code}` };
}

export interface GateOutcome {
  ok: boolean;
  /** 2, 3 or 4: a login, a human or a confirmation is needed. The agent cannot fix that; the run stops. */
  needsHuman: boolean;
  reason: string;
  /** Only the failing part, trimmed: what a fix round gets to see. */
  failure: string;
  /** No verdict within the time it was given (killed): not a failed check. */
  timedOut?: boolean;
  /** Steps this machine could not run (a missing host capability); with no failed step the verdict is incomplete. */
  needsHost?: string[];
  /**
   * A structured "passed, incomplete" verdict (no failed step, steps left for a missing capability): the ids of every
   * step left unchecked, the ones the machine lacked a capability for and the ones skipped after them.
   */
  unchecked?: string[];
  /** Ids of the steps that failed. */
  failedSteps?: string[];
}

export async function gate(
  s: Settings,
  exec: Exec,
  cwd: string,
  name: "fast" | "full" | "deploy",
  /** Packs being released: the strict deploy gate then counts only their steps and the product's own. */
  platforms: string[] = [],
  env?: Record<string, string>,
  /**
   * `base`: gate only the steps the change since this ref touches (`--affected --base`; the base carries its own
   * green gate, so a content-only change waits on no device lane). `timeoutS`: the run's gate budget.
   */
  opts: { base?: string; timeoutS?: number } = {},
): Promise<GateOutcome> {
  const scope = platforms.length ? ` --platform ${platforms.join(",")}` : "";
  const affected = name === "full" && opts.base ? ` --affected --base ${shellQuote(opts.base)}` : "";
  const args = name === "deploy" ? `gate deploy --strict${scope}` : `gate ${name}${affected}`;
  const timeoutS = opts.timeoutS ?? KIT_COMMAND_TIMEOUT_S;
  // the build-queue class of its jobs: deploy (release qualify) urgent, a change's gate normal; the caller's env wins
  const r = await kit(s, exec, cwd, args, timeoutS, { ...gateClass(name), ...env });
  if (r.code === 0 && r.status !== "error") return { ok: true, needsHuman: false, reason: "", failure: "" };
  // Stopped by the run's budget (exec timeout, no verdict): usually remote steps still waiting in a build queue. Not
  // a failed check: no fix round, the runner parks the change instead (`gate_queue`).
  if (r.noJson && r.exit === 124)
    return {
      ok: false,
      needsHuman: false,
      timedOut: true,
      reason: `gate ${name} gave no verdict within the run's gate budget (${timeoutS}s)`,
      failure: "",
    };
  // The build queue itself failed (no gate JSON back: 75 = no room, 76 = no capable host, 255 = the job's machine
  // dropped): no check ran, so no fix round; the change is parked and resumed like a queued gate (`gate_queue`).
  const queueFail = /build queue returned no gate JSON \(exit (75|76|255)\)/.exec(r.reason ?? "");
  if (queueFail)
    return {
      ok: false,
      needsHuman: false,
      timedOut: true,
      reason: `gate ${name}: the build queue gave no verdict (exit ${queueFail[1]}), not a failed check`,
      failure: "",
    };
  // The gate's exit code is its verdict. A vendored CLI that reused an offloaded pass exited 0 without the JSON
  // object (note 0.2.0-gate-offload-json): a pass, not a failed check that sends the agent into fix rounds.
  if (r.noJson && r.exit === 0) return { ok: true, needsHuman: false, reason: "", failure: "" };
  const steps = Array.isArray(r.data.steps) ? (r.data.steps as Record<string, unknown>[]) : [];
  const failed = steps.filter((x) => x.status === "failed").map((x) => tail(JSON.stringify(x), 60, 3000));
  return {
    ok: false,
    needsHuman: r.code >= 2 && r.code <= 4,
    reason: r.reason || `gate ${name}: exit ${r.code}`,
    failure: failed.length ? failed.join("\n") : tail(r.raw, 40, 3000),
    needsHost: Array.isArray(r.data.needsHost) ? (r.data.needsHost as unknown[]).map(String) : [],
    ...(r.code === 5 && r.data.incomplete === true && r.data.ok === true
      ? { unchecked: steps.filter((x) => Array.isArray(x.needs) && x.needs.length).map((x) => String(x.id)) }
      : {}),
    failedSteps: steps.filter((x) => x.status === "failed").map((x) => String(x.id)),
  };
}

/** Commit status a merge needs (`kit gate` posts it; branch protection may require it). */
export const GATE_STATUS_CONTEXT = "kit/gate-full";

/**
 * State of `kit/gate-full` on a commit at the git host (`success`, `failure`, `pending`, `none`), or null when it
 * cannot be read (no forge, no login, an older kit without `kit forge`): never a merge proof (the merge is held).
 */
export async function gateStatus(s: Settings, exec: Exec, cwd: string, sha: string): Promise<string | null> {
  const r = await kit(s, exec, cwd, `forge status get ${sha} --context ${GATE_STATUS_CONTEXT}`, 120);
  if (r.code !== 0 || r.status === "error") return null;
  return typeof r.data.state === "string" ? r.data.state : null;
}

/** Post `kit/gate-full` success on a commit whose full gate just passed; best effort (a failure only shows in the
 * forge's refusal to merge). */
export async function postGateStatus(
  s: Settings,
  exec: Exec,
  cwd: string,
  sha: string,
  description: string,
  url = "",
): Promise<boolean> {
  const link = url ? ` --target-url ${shellQuote(url)}` : "";
  const r = await kit(
    s,
    exec,
    cwd,
    `forge status set ${sha} --state success --context ${GATE_STATUS_CONTEXT} --description ${shellQuote(description)}${link}`,
    120,
  );
  return r.code === 0 && r.status !== "error";
}

/** Link the gate status shows: the hub's page of this run when the runner knows the hub (`KIT_HUB_URL`). */
export function runPageUrl(s: Settings, job: string, runId: string, env = process.env): string {
  const hub = env.KIT_HUB_URL?.trim().replace(/\/+$/, "");
  return hub
    ? `${hub}/autopilot/${encodeURIComponent(s.product)}/${encodeURIComponent(job)}/runs/${encodeURIComponent(runId)}`
    : "";
}
