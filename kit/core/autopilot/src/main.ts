#!/usr/bin/env bun

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { settleTelemetry } from "../../cli/src/telemetry.ts";
import { dropGitHookEnv } from "../../gates/src/git-env.ts";
import { assertPin } from "../../gates/src/pin.ts";
import { retryMinute } from "./busy-retry.ts";
import { costTagEnv, findJob, loadSettings, resolveJob, toCron } from "./config.ts";
import { agedOpen, fileBreach } from "./issue-age.ts";
import { parseFixes, queueTransition } from "./issues.ts";
import { KIT_COMMAND_TIMEOUT_S } from "./kit.ts";
import { Ledger } from "./ledger.ts";
import { syncMonitors } from "./monitors.ts";
import {
  type AdhocInput,
  closeDecision,
  deliverySummary,
  eventBlocker,
  flushOutbox,
  recordAdhoc,
  type WatchRun,
  watchRun,
} from "./outbox.ts";
import { retryBusy, runJob } from "./pipeline.ts";
import { runReleaseHooks } from "./release-hooks.ts";
import { sweepReleased } from "./release-sweep.ts";
import { digest, fleetDigest, flushReports, reportNoStart, speedLine, speedReport } from "./report.ts";
import { acquireReleaseLock, catchUp, listen, pausedBy, quotaPausedUntil, releaseWaitS, trigger } from "./trigger.ts";
import { EXIT, type Settings } from "./types.ts";
import { realExec } from "./util.ts";

// A run started from a git hook must not carry the hook's repository into its worktrees.
dropGitHookEnv();
// A pinned dispatch (KIT_PIN) runs only as that Kit revision: anything else exits 78 before doing anything.
assertPin(import.meta.dir);

/** Same output contract as the kit CLI: one JSON object with --json, one line for people otherwise. */
interface Out {
  status: "ok" | "action_required" | "error";
  reason: string;
  data: Record<string, unknown>;
  next: string[];
  code: number;
  human?: string;
}

const USAGE = `autopilot <command> [--json] [--repo <dir>]
  run <job> [--dry-run] [--issue <ID> [--watch-project <p>]] [--resume <run_id>]  run one job through the fixed pipeline (exit 75 = skipped)
  run support-research --input <question.json> --out <answer.json> [--at <sha>]  read-only research of one live-chat
                            question (built-in job, never scheduled; prompts/support-research.md)
                            \`run ops-followup\` (self-handling on): re-run or fix what other jobs handed off; the
                            dry run lists the open tasks
  trigger [--issue <ID>] [--dry-run]   start the urgent job now through the trigger guard (any push calls this)
  listen [--dry-run]        follow watch's urgent feed and trigger at once (long-lived; keep it running)
  schedule                  what the agent host's scheduler must run: one entry per job + the daily digest + the
                            busy retry (every 30 min)
  sandbox check             can this host run reader sessions in the OS sandbox (root, systemd, relay file, enforcing
                            host; security.md rule 10): prints the unit's properties, exit 1 with the reason if not
  sandbox relay init --provider claude-plan|anthropic|openai [--out <file>] [--models a,b] [--stdin] [--check]
                            write the relay file (0600) from the provider's env var (CLAUDE_CODE_OAUTH_TOKEN of
                            \`claude setup-token\`, ANTHROPIC_API_KEY, OPENAI_API_KEY) or stdin; never printed; an
                            identical file is left alone; --check: exit 0 same, 1 differs or missing, writes nothing
  decide --head <sha> [--trust untrusted|hostile] [--job <id>]  the merge decision of a change made outside the
                            runner from outsiders' text (security.md rule 4, second check incl.): exit 0 = may merge, 3 = held
  retry                     start again the scheduled jobs whose start found every agent lease taken (\`skipped /
                            busy\`), once their 30 min wait is over; for up to 6 h, then the job's row is \`failed /
                            busy\`. Nothing due = ends at once, no agent session
  monitors [--prune|--off] [--paused <job,...>] [--dry-run]  put every scheduled job's config (schedule, margin, max
                            runtime) on its watch monitor WITHOUT a check-in (production runner, write token): run it
                            wherever the schedule is (re)registered or a job is paused/resumed; --prune disables the
                            monitors of jobs this runner started or registered that are no longer scheduled, --off
                            all of them (the host stops scheduling the product), --paused those of jobs the scheduler holds paused (the
                            next sync without them enables them again). Exit 1
                            when a monitor could not be updated (or watch lacks the endpoint)
  report digest [--fleet]   send the daily digest of this product (or one line per product of this machine); the
                            product digest also runs the issue-age check and files a breach
  issue-age [--file]        watch issues of this product open > 24 h and not blocked on the owner (rule 18): exit 1
                            lists them, --file hands ONE task a day to the follow-up job; exit 2 = watch could not tell
  report speed [--dry-run]  the fleet's delivery speed, last 7 days vs the week before (lead time p50, held %, gate
                            p50) as one report, at most once in 6 days (schedule it weekly); --dry-run only prints it
  status                    runs of the last 24 h, outbox backlog, held reports
  outbox flush              deliver the outbox now (exit 1 when something could not be delivered)
  ledger [--since <ISO>]    run history as JSON
  close <run_id> --note <text>  settle a run that waits for the owner (needs you), or a failed run whose cause was
                            fixed outside a run: records \`decided\` and tells watch, so the hub stops counting the
                            decision / the failure (a newer failed run counts again); the note says what settled it.
                            A run this ledger lacks (another runner's, a scratch run's) is read from watch
  record --summary <text> [--job <job>|adhoc] [--result ok|failed|abandoned] [--outcome <word>] [--issue ID,ID]
         [--fixes-from <git range>] [--issue-state pr_open|fixed|released|blocked|none] [--pr URL] [--commit SHA]
         [--release R] [--settles RUN_ID,RUN_ID] [--actor WHO] [--started ISO] [--ended ISO] [--key K] [--ask TEXT]
                            record work done OUTSIDE the runner (agent session, transient unit, manual merge or
                            release) as one ad-hoc run: ledger row + \`autopilot.run\` event (the hub shows it), Watch
                            work state of the issues (default from the facts: release -> released, commit -> fixed,
                            pr -> pr_open) and \`close\` of the runs it settled; --key makes it idempotent;
                            --ask hands TEXT to the follow-up job as an operator task (agent work, never the owner's)
  release -- <command...>   run a manual release under the product's release lock (the runner's deploy step takes
                            the same lock; waits up to KIT_AUTOPILOT_RELEASE_WAIT_S, default 1800 s)
host fleet lanes (autopilot.md rule 19; run from the host's Kit checkout, read --fleet-config, default
$KIT_FLEET_CONFIG or /etc/kit-host/fleet-host.json):
  lane run <lane> [--shadow] [--product <p>]  queue the due entries of one lane (care, release, growth, custom,
                            digest, platform) for the products whose lane is shadow/fleet (fleet/owners.json)
  dispatch [--dry-run]      start queued fleet work by priority, host leases, breakers and pause flags
  reap                      settle ended runs, expire stale items, breakers, freshness; writes fleet/status.json
  fleet status | fleet manifest [--write] [--repo <dir> --product <p>] | fleet diff [--since <ISO>]`;

function parse(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (!a.startsWith("--")) pos.push(a);
    else if (a.includes("=")) flags[a.slice(2, a.indexOf("="))] = a.slice(a.indexOf("=") + 1);
    else if (
      ["json", "dry-run", "help", "fleet", "prune", "off", "shadow", "write", "stdin", "check", "file"].includes(
        a.slice(2),
      )
    )
      flags[a.slice(2)] = "1";
    else flags[a.slice(2)] = argv[++i] ?? "";
  }
  return { pos, flags };
}

const ok = (data: Record<string, unknown>, human: string, next: string[] = []): Out => {
  return { status: "ok", reason: "", data, next, code: EXIT.ok, human };
};
const fail = (reason: string, code: number = EXIT.error, data: Record<string, unknown> = {}): Out => {
  return { status: "error", reason, data, next: [], code };
};

/** Seconds a job's `verify` may take: its command and its health poll, each up to `timeoutS`. */
const verifyS = (j: Settings["jobs"][number]) =>
  j.verify ? j.verify.timeoutS * (Number(!!j.verify.run) + Number(!!j.verify.url)) : 0;

/**
 * Entries for any scheduler, in UTC. The runner never installs them: the agent host's scheduler does, or the OS's
 * own timers through `kit/core/autopilot/schedulers/os-timers.ts` (it reads this function).
 */
export function schedule(s: Settings): Out {
  const run = (args: string) => `bun kit/core/autopilot/src/main.ts ${args}`;
  const entries = s.jobs
    .filter((j) => j.schedule && j.needs.every((n) => s.hostCaps.includes(n)))
    .map((j) => ({
      id: `${s.product}-${j.id}`,
      cron: toCron(j.schedule ?? ""),
      cwd: s.repoDir,
      command: run(`run ${j.id}`),
      // The agent deadline does not include production rollout/verification. Leave cleanup and reporting time too.
      timeoutS:
        Math.ceil(j.timeoutMin * 60) +
        300 +
        (j.deploy
          ? releaseWaitS() +
            (typeof j.deploy === "object" && "run" in j.deploy ? (j.deploy.timeoutS ?? 1800) : KIT_COMMAND_TIMEOUT_S) +
            verifyS(j)
          : j.merge === "none"
            ? verifyS(j)
            : 0) +
        // the re-runs a follow-up run starts may take 4 h on top of its own limit (`followupPrep`)
        (j.kind === "followup" ? 4 * 3600 : 0),
    }));
  // Scheduled starts that found every agent lease taken are started again from here (`busy-retry.ts`): no session
  // when nothing is due. Its limit is the longest job's, as it runs that job.
  if (entries.length) {
    const m = retryMinute(s.product);
    entries.push({
      id: `${s.product}-retry`,
      cron: `${m},${m + 30} * * * *`,
      cwd: s.repoDir,
      command: run("retry"),
      timeoutS: Math.max(...entries.map((e) => e.timeoutS)),
    });
  }
  entries.push({
    id: `${s.product}-digest`,
    cron: toCron(s.report.digestAt),
    cwd: s.repoDir,
    command: run("report digest"),
    timeoutS: 300,
  });
  // The search collector is a script, not an agent session (tracking.md rule 12).
  if (s.search?.schedule)
    entries.push({
      id: `${s.product}-search`,
      cron: toCron(s.search.schedule),
      cwd: s.repoDir,
      command: s.search.command,
      timeoutS: 900,
    });
  // The event trigger is a long-lived process, not a timer: the host keeps it running (rule 14).
  const services = s.trigger ? [{ id: `${s.product}-urgent-listen`, cwd: s.repoDir, command: run("listen") }] : [];
  const skipped = s.jobs.filter((j) => j.schedule && !j.needs.every((n) => s.hostCaps.includes(n))).map((j) => j.id);
  const human = [
    ...entries.map((e) => `${e.cron.padEnd(14)} ${e.id} (timeout ${e.timeoutS}s): cd ${e.cwd} && ${e.command}`),
    ...services.map((e) => `${"keep running".padEnd(14)} ${e.id}: cd ${e.cwd} && ${e.command}`),
  ].join("\n");
  return ok({ timezone: "UTC", entries, services, skipped }, human);
}

async function command(pos: string[], flags: Record<string, string>, rest: string[] = []): Promise<Out> {
  const [cmd, arg] = pos;
  if (!cmd || flags.help) return ok({ usage: USAGE }, USAGE);
  // host-wide fleet lanes (fleet/cli.ts): they read the host's fleet config, not one product's kit.config
  if (["lane", "dispatch", "reap", "fleet"].includes(cmd)) {
    const { fleetCommand } = await import("./fleet/cli.ts");
    const r = await fleetCommand(
      pos,
      flags,
      (s) => schedule(s).data as { entries: { id: string; cron: string; timeoutS: number }[] },
    );
    return r.code === 0 ? ok(r.data, r.human) : { ...fail(r.human, r.code, r.data), human: r.human };
  }
  if (cmd === "sandbox" && arg === "relay") {
    // host-wide like the fleet commands: the relay file of this machine, from the operator's own model login
    if (pos[2] !== "init")
      return fail("usage: autopilot sandbox relay init --provider <p> [--out f] [--stdin] [--check]");
    const { relayCheck, relayInit } = await import("./sandbox/relay-init.ts");
    try {
      if (flags.check) {
        const r = await relayCheck(flags);
        return r.ok ? ok({ file: flags.out || "/etc/kit/sandbox-relay.json", drift: false }, r.human) : fail(r.human);
      }
      const human = await relayInit(flags);
      return ok({ file: flags.out || "/etc/kit/sandbox-relay.json" }, human);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  }
  const s = await loadSettings(resolve(flags.repo ?? process.cwd()));
  costTagEnv(s, process.env);
  if (cmd === "release") {
    if (!rest.length) return fail("usage: autopilot release -- <command...>");
    const unlock = await acquireReleaseLock(s, releaseWaitS() * 1000, 3 * 3600_000);
    if (!unlock) return fail("another release of this product is still going", EXIT.checks);
    try {
      const env = { ...process.env };
      dropGitHookEnv(env);
      const code = Bun.spawnSync(rest, { cwd: s.repoDir, env, stdio: ["inherit", "inherit", "inherit"] }).exitCode;
      return code === 0 ? ok({ code }, "release: done") : fail(`release: ${rest.join(" ")} exit ${code}`, code);
    } finally {
      unlock();
    }
  }
  if (cmd === "run") {
    if (!arg) return fail("usage: autopilot run <job> [--dry-run] [--resume <run_id>]");
    // Started by the trigger for an issue of another followed project (`trigger.projects`): claim it there.
    const project = flags["watch-project"];
    if (project && !s.trigger?.projects.includes(project))
      return fail(`--watch-project ${project} is not in trigger.projects`);
    const run = project ? { ...s, watch: { ...s.watch, project } } : s;
    if (flags.input && !flags.out) return fail("run --input needs --out <answer file>");
    const r = await runJob(run, arg, {
      dryRun: flags["dry-run"] === "1",
      issue: flags.issue || null,
      resume: flags.resume || null,
      research: flags.input ? { input: flags.input, out: flags.out ?? "", at: flags.at || null } : null,
    });
    const data = {
      run_id: r.runId,
      run_status: r.status,
      outcome: r.outcome,
      detail: r.detail,
      run: r.record,
      delivery: r.delivery,
      report: r.report,
      prompt: r.prompt,
      command: r.command,
      steps: r.steps,
    };
    const line = `${s.product}/${arg} ${r.runId}: ${r.status} (${r.outcome})${r.detail ? ` ${r.detail}` : ""}`;
    // A dry run shows the exact host command too: it is the thing to check (limits, profile, toolsets).
    const steps = r.steps ? Object.entries(r.steps).map(([k, v]) => `${k}: ${v ?? "-"}`) : [];
    const human = r.command ? [line, r.command, ...steps].join("\n") : line;
    if (r.exit === EXIT.ok) return ok(data, human);
    const status = r.exit === EXIT.skipped || r.exit === EXIT.human ? "action_required" : "error";
    return { status, reason: `${r.outcome}${r.detail ? `: ${r.detail}` : ""}`, data, next: [], code: r.exit, human };
  }
  if (cmd === "decide") {
    // A change made outside the runner from outsiders' text (live-chat learned answers): the same merge decision a
    // contained run gets (security.md rule 4: protected paths, modes, canaries, secret scan, second check). Exit 0 =
    // may merge, 3 = held, 75 = no verdict yet (the review's box failed). Only below-operator trust: an operator change needs no decision.
    const head = flags.head ?? "";
    const trust = flags.trust || "untrusted";
    if (!/^[0-9a-f]{40}$/.test(head) || !["untrusted", "hostile"].includes(trust))
      return fail("usage: autopilot decide --head <40-hex sha> [--trust untrusted|hostile] [--job <id>]");
    const { mergeDecision } = await import("./pipeline.ts");
    const { reviewInBox } = await import("./review.ts");
    const { ulid } = await import("./util.ts");
    const job = flags.job ? findJob(s, flags.job) : resolveJob({ id: "learned", kind: "support" }, s.agent.toolsets);
    const runId = ulid();
    const d = await mergeDecision(s, realExec, s.repoDir, job, runId, trust, "contained", [], head, (diff) =>
      reviewInBox({ s, exec: realExec, env: process.env, runId, job, diff }),
    );
    const human = d.allow ? `decide ${head.slice(0, 12)}: allow` : `decide ${head.slice(0, 12)}: held: ${d.reason}`;
    if (d.allow) return ok({ ...d }, human);
    // a canary in the change is an attack: one urgent report, like a runner's own merge (rule 4)
    if (d.attack) {
      const { reportSecurity } = await import("./report.ts");
      const ledger = Ledger.open(s.stateDir);
      try {
        const what = `${job.id} change ${head.slice(0, 12)}: ${d.reason}`;
        await reportSecurity(ledger, s, { id: `${runId}:security`, kind: "canary", what }, { exec: realExec }).catch(
          () => false,
        );
      } finally {
        ledger.close();
      }
    }
    // the second check's machine failed: no verdict (75 = try again later), never a merge
    return { ...fail(human, d.retry ? EXIT.skipped : 3, { ...d }), human };
  }
  if (cmd === "schedule") return schedule(s);
  if (cmd === "sandbox" && arg === "check") {
    // can this host box reader sessions and contained runs (security.md rules 10, 13), with which unit: never a secret
    const { boxConfig, boxProblem, describeBox } = await import("./sandbox/box.ts");
    const c = boxConfig(s);
    const problem = boxProblem(c);
    const { legacySandboxKinds, unboxedKinds } = await import("./sandbox/contained.ts");
    const unboxed = [...unboxedKinds()].join(",");
    const kinds = unboxed
      ? `all but ${unboxed} (KIT_CONTAINED_UNBOXED in the product's env files or the host file: those run without the box, one digest line each)`
      : "all (no KIT_CONTAINED_UNBOXED)";
    const legacy = legacySandboxKinds()
      ? `\nwarning: KIT_SANDBOX_KINDS=${legacySandboxKinds()} is ignored now (every contained kind is boxed); use KIT_CONTAINED_UNBOXED for a kind this host cannot box yet`
      : "";
    const human = `${describeBox(c, process.env)}\nenforcing host: ${s.agent.contained ?? "(none: agent.contained / KIT_AGENT_CONTAINED; contained runs are skipped)"}\ncontained kinds boxed: ${kinds}${legacy}`;
    const lever = { unboxed: [...unboxedKinds()], legacySandboxKinds: legacySandboxKinds() || null };
    return problem || !s.agent.contained
      ? { ...fail(problem || "no enforcing agent host", EXIT.error, { problem, ...lever }), human }
      : ok({ problem: "", ...lever }, human);
  }
  if (cmd === "retry") {
    const retried = await retryBusy(s);
    const human = retried.length
      ? retried.map((r) => `${s.product}/${r.job} ${r.run_id ?? ""}: ${r.run_status ?? ""} (${r.outcome})`).join("\n")
      : "retry: nothing due";
    return ok({ retried }, human);
  }
  if (cmd === "monitors") {
    const r = await syncMonitors(s, process.env, {
      dryRun: flags["dry-run"] === "1",
      prune: flags.prune === "1",
      off: flags.off === "1",
      paused: (flags.paused ?? "")
        .split(",")
        .map((j) => j.trim())
        .filter(Boolean),
    });
    if (r.skipped) return ok({ ...r }, `monitors: skipped (${r.skipped})`);
    const moved = r.actions.filter((a) => a.action !== "keep");
    const human = [
      `monitors ${s.product}: ${r.actions.length - moved.length} up to date, ${moved.length} ${flags["dry-run"] ? "to change" : "changed"}${r.errors ? `, ${r.errors} failed` : ""}`,
      ...moved.map(
        (a) =>
          `${a.action} ${a.slug}${a.from !== undefined ? ` ${a.from ?? "-"} ->` : ""} ${a.to ?? "disabled"}${a.status ? ` (${a.status})` : ""}${a.error ? ` ERROR ${a.error}` : ""}`,
      ),
    ].join("\n");
    return r.errors
      ? { ...fail(`monitors: ${r.errors} not updated`, EXIT.error, { ...r }), human }
      : ok({ ...r }, human);
  }
  if (cmd === "trigger") {
    const o = { issue: flags.issue || null, dryRun: flags["dry-run"] === "1" };
    // Without an issue id the trigger looks at watch first (zero tokens) and starts only when something is urgent.
    const d = o.issue ? trigger(s, o) : await catchUp(s, o);
    if (!d) return ok({ start: false, reason: "nothing_urgent" }, "trigger: nothing urgent");
    if (!o.dryRun) await reportNoStart(s, d);
    return ok({ ...d }, `trigger: ${d.issue ?? "-"} ${d.reason}${d.pid ? ` (pid ${d.pid})` : ""}`);
  }
  if (cmd === "listen") {
    await listen(s, { dryRun: flags["dry-run"] === "1" });
    return ok({}, "listen: stopped");
  }
  const ledger = Ledger.open(s.stateDir);
  try {
    if (cmd === "issue-age") {
      const c = await agedOpen(s, process.env);
      const filed = flags.file === "1" ? fileBreach(ledger, s, c) : null;
      const data = { ...c, filed };
      const line = `${c.line}${filed ? ` (filed for the follow-up job: ${filed})` : ""}`;
      return c.code === 0 ? ok(data, line) : fail(line, c.code === 1 ? EXIT.error : 2, data);
    }
    if (cmd === "report" && arg === "digest") {
      // A production schedule can skip every job via precheck. Retry booking without starting a paid run.
      const delivery = s.environment === "production" && s.cashbook.url ? await flushOutbox(ledger, s) : undefined;
      // the fix loop's daily check (rule 18): a product issue open > 24 h becomes one follow-up task; never fatal
      if (!flags.fleet && s.watch.url) fileBreach(ledger, s, await agedOpen(s, process.env));
      await flushReports(ledger, s, s.product);
      const d = flags.fleet ? await fleetDigest(ledger, s) : await digest(ledger, s);
      return ok({ ...d, ...(delivery && { delivery }) }, d.sent ? d.text : "digest: nothing worth a message");
    }
    if (cmd === "report" && arg === "speed") {
      if (flags["dry-run"]) {
        const line = speedLine(ledger, s, Date.now());
        return ok({ sent: false, ...line }, line.text);
      }
      const d = await speedReport(ledger, s);
      return ok(d, d.sent ? d.text : `speed: already reported this week; ${d.text}`);
    }
    if (cmd === "status") {
      const runs = ledger.listRuns(Date.now() - 86400_000, 50, s.product);
      const held = ledger.reports(s.product, Date.now() - 3 * 86400_000, true).length;
      // Why each job did (or did not do) something on its last start, skips included.
      const lastDir = join(s.stateDir, "last");
      const last = Object.fromEntries(
        (existsSync(lastDir) ? readdirSync(lastDir) : [])
          .filter((f) => f.startsWith(`${s.product}.`) && f.endsWith(".json"))
          .map((f) => [f.slice(s.product.length + 1, -5), JSON.parse(readFileSync(join(lastDir, f), "utf8"))]),
      );
      const quota = quotaPausedUntil(s);
      const paused = pausedBy(s);
      const data = { outbox: ledger.backlog(), heldReports: held, paused, quotaUntil: quota || null, last, runs };
      const why = Object.entries(last).map(([job, l]) => `${job}: ${l.outcome}${l.detail ? ` (${l.detail})` : ""}`);
      const head = `${runs.length} runs in 24 h; outbox ${data.outbox}; ${held} reports held${paused ? `; PAUSED by ${paused}` : ""}${quota ? `; quota pause until ${new Date(quota).toISOString()}` : ""}`;
      return ok(data, [head, ...why].join("\n"));
    }
    if (cmd === "outbox" && arg === "flush") {
      const d = await flushOutbox(ledger, s);
      if (d.failed + d.rejected === 0) return ok({ ...d }, `outbox: ${d.delivered} delivered, ${d.left} left`);
      const reason = `outbox: ${d.failed} failed, ${d.rejected} rejected, ${d.left} left (retried on the next flush)`;
      return fail(reason, EXIT.error, { ...d });
    }
    if (cmd === "close") {
      if (!arg) return fail(`close needs a run id\n${USAGE}`);
      if (!(flags.note ?? "").trim()) return fail("--note is required: what settled the ask");
      const remote = await remoteRuns(ledger, s, [arg]);
      const missing = remote.errors[arg];
      if (missing) return fail(missing);
      const c = closeDecision(ledger, s, arg, flags.note ?? "", Date.now(), remote.runs[arg]);
      if ("error" in c) return fail(c.error);
      const d = await flushOutbox(ledger, s);
      // the hub reads only Watch: a close that queued no event settled nothing anyone sees
      const blocked = eventBlocker(s);
      if (blocked)
        return fail(
          `closed ${arg} in this ledger only: no Watch event was queued (${blocked}), so the hub still shows it; run close again with the runner's environment`,
          EXIT.error,
          { run: c.record, delivery: d },
        );
      const sent = d.failed + d.rejected === 0 ? "sent" : `queued (${d.failed + d.rejected} not delivered yet)`;
      return ok(
        { run: c.record, delivery: d },
        `closed ${arg} (${c.record.job}): ${c.record.summary} [watch event ${sent}]`,
      );
    }
    if (cmd === "record") {
      const list = (v?: string) => (v ?? "").split(/[\s,]+/).filter(Boolean);
      const time = (v?: string) => {
        if (!v) return undefined;
        const t = Date.parse(v);
        if (Number.isNaN(t)) throw new Error(`not a date: ${v}`);
        return t;
      };
      const issues = list(flags.issue);
      if (flags["fixes-from"]) {
        const log = Bun.spawnSync(["git", "-c", "safe.directory=*", "log", "--format=%B%x00", flags["fixes-from"]], {
          cwd: s.repoDir,
          stdout: "pipe",
          stderr: "pipe",
        });
        if (log.exitCode !== 0) return fail(`--fixes-from: git log ${flags["fixes-from"]}: ${log.stderr.toString()}`);
        issues.push(...parseFixes(log.stdout.toString()));
      }
      const state = flags["issue-state"];
      if (state && !["claimed", "pr_open", "fixed", "released", "blocked", "none"].includes(state))
        return fail(`--issue-state ${state}: pr_open|fixed|released|blocked|none`);
      const settles = list(flags.settles);
      const remote = await remoteRuns(ledger, s, settles);
      const r = recordAdhoc(ledger, s, {
        summary: flags.summary ?? "",
        job: flags.job,
        result: flags.result as AdhocInput["result"],
        outcome: flags.outcome,
        issues,
        issueState: state as AdhocInput["issueState"],
        pr_url: flags.pr || null,
        commit: flags.commit || null,
        release: flags.release || null,
        actor: flags.actor || process.env.KIT_RECORD_ACTOR,
        settles,
        remote: remote.runs,
        started_at: time(flags.started),
        ended_at: time(flags.ended),
        key: flags.key,
        ask: flags.ask,
      });
      if ("error" in r) return fail(r.error);
      // A recorded release at a known commit also ships every earlier fix still `fixed` on Watch (release-sweep.ts).
      const swept: string[] = [];
      const rel = r.record;
      if (rel.status === "ok" && rel.release && rel.commit && (state ?? "released") === "released") {
        await realExec(["git", "-c", "safe.directory=*", "fetch", "--quiet", "origin"], {
          cwd: s.repoDir,
          timeoutS: 120,
        }).catch(() => null);
        for (const f of await sweepReleased(s, realExec, s.repoDir, rel.commit, process.env, { skip: rel.issues })) {
          queueTransition(ledger, s, rel, f.id, "released", {
            commit: f.commit,
            release: rel.release,
            note: `shipped by release ${rel.release} (adhoc run ${rel.run_id})`,
            force: true,
          });
          swept.push(f.id);
        }
        // host release hooks (release-hooks.ts) follow every recorded release too
        for (const h of await runReleaseHooks(realExec, {
          product: s.product,
          commit: rel.commit,
          release: rel.release,
          cwd: s.repoDir,
        }))
          if (h.code !== 0) console.error(`release hook ${h.hook} exit ${h.code}: ${h.detail}`);
      }
      // a settled run in neither the ledger nor watch: say why watch did not have it
      r.errors = r.errors.map((e) => {
        const id = e.slice(0, e.indexOf(":"));
        return remote.errors[id] ? `${id}: ${remote.errors[id]}` : e;
      });
      const d = await flushOutbox(ledger, s);
      const { sent, refused } = deliverySummary(d);
      const rec = r.record;
      const blocked = eventBlocker(s);
      if (blocked)
        return fail(
          `recorded ${rec.run_id} in this ledger only: no Watch event was queued (${blocked}), so the hub never sees it; record again with the runner's environment`,
          EXIT.error,
          { run: rec, closed: r.closed, errors: r.errors, delivery: d },
        );
      const human = [
        `recorded ${rec.run_id} ${s.product}/${rec.job} ${rec.status}/${rec.outcome}${rec.issues.length ? ` issues ${rec.issues.join(",")}` : ""}${swept.length ? ` also released ${swept.join(",")}` : ""}${r.closed.length ? ` closes ${r.closed.join(",")}` : ""} [watch ${sent}]`,
        ...refused.map((e) => `watch refused ${e}`),
        ...r.errors.map((e) => `not closed: ${e}`),
      ].join("\n");
      const data = { run: rec, released: swept, closed: r.closed, errors: r.errors, delivery: d };
      if (d.rejected)
        return {
          status: "error",
          reason: `watch refused ${d.rejected} update(s): ${refused.join("; ")}`,
          data,
          next: [],
          code: EXIT.error,
          human,
        };
      return ok(data, human);
    }
    if (cmd === "ledger") {
      const runs = ledger.listRuns(flags.since ? Date.parse(flags.since) : 0);
      return ok({ runs }, JSON.stringify(runs));
    }
  } finally {
    ledger.close();
  }
  return fail(`unknown command: ${pos.join(" ")}\n${USAGE}`);
}

/**
 * Runs to settle that this ledger does not hold, read from watch (`watchRun`): another runner's or a scratch run's
 * ask the hub still shows. `errors` has the reason per run id found in neither place.
 */
async function remoteRuns(
  ledger: Ledger,
  s: Settings,
  ids: string[],
): Promise<{ runs: Record<string, WatchRun>; errors: Record<string, string> }> {
  const runs: Record<string, WatchRun> = {};
  const errors: Record<string, string> = {};
  for (const id of ids) {
    if (ledger.getRun(id)) continue;
    const w = await watchRun(s, id, process.env);
    if ("error" in w) errors[id] = w.error;
    else runs[id] = w;
  }
  return { runs, errors };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const cut = argv.indexOf("--");
  const { pos, flags } = parse(cut < 0 ? argv : argv.slice(0, cut));
  const out = await command(pos, flags, cut < 0 ? [] : argv.slice(cut + 1)).catch((e: unknown) =>
    fail(e instanceof Error ? e.message : String(e)),
  );
  if (flags.json)
    console.log(JSON.stringify({ status: out.status, reason: out.reason, data: out.data, next: out.next }));
  else if (out.code === EXIT.ok || out.human) console.log(out.human ?? "ok");
  else console.error(out.reason);
  await settleTelemetry();
  process.exit(out.code);
}
