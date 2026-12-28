import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readFollowup, readResult } from "./src/agent.ts";
import { askOf, environmental, handoffOf, ownerTag, tagAction, waitsForOwner } from "./src/asks.ts";
import { finishRun } from "./src/completion.ts";
import { FOLLOWUP_JOB, resolveSettings } from "./src/config.ts";
import {
  bookChecks,
  HANDOFF_LIMIT,
  handOff,
  markUnsettled,
  openTasks,
  rerunProves,
  taskLines,
} from "./src/followup.ts";
import { Ledger } from "./src/ledger.ts";
import { closeDecision, openAsk, openAsks, runResult } from "./src/outbox.ts";
import { buildPrompt } from "./src/prompt.ts";
import { classify } from "./src/report.ts";
import type { RunRecord, Settings } from "./src/types.ts";

// Self-handling (owner rule): only money, identity, legal, destructive and device steps wait for the owner; every other ask
// and every failure goes to the follow-up job first, and the hub shows `failing` only when that did not help.

let seq = 0;
const T0 = Date.now() - 3600_000;
const rec = (over: Partial<RunRecord>): RunRecord => ({
  run_id: `R${String(++seq).padStart(4, "0")}`,
  product: "demo",
  job: "bugfix",
  kind: "bugfix",
  host: "h",
  model: null,
  status: "ok",
  outcome: "no_change",
  detail: "",
  started_at: T0 + seq * 1000,
  ended_at: T0 + seq * 1000 + 500,
  timeout_s: 60,
  sessions: 1,
  turns: 1,
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  cost_usd: 0,
  pr_url: null,
  issues: [],
  phases: {},
  summary: "",
  action: "",
  ...over,
});

function settings(followup = true): Settings {
  const dir = mkdtempSync(join(tmpdir(), "kit-selfhandle-"));
  const autopilot = { product: "demo", stateDir: join(dir, "state"), followup, jobs: ["bugfix" as const] };
  return resolveSettings({ autopilot }, dir, {});
}

describe("classify an ask", () => {
  test("only a tagged owner category is the owner's; everything else is an operator task", () => {
    expect(ownerTag("needs: owner(money) raise the Cloudflare plan")).toBe("money");
    expect(ownerTag("Enter the SMS code. needs: owner(identity)")).toBe("identity");
    expect(ownerTag("needs: owner(Legal) accept the new DPA")).toBe("legal");
    expect(ownerTag("needs: owner(destructive) drop table events_2024")).toBe("destructive");
    expect(ownerTag("needs: owner(device) enable Accessibility for /usr/local/bin/buildq")).toBe("device");
    // owner 2026-12-15: only extra spend waits for the owner; other tags (and outreach approvals) are agent work
    expect(askOf({ outcome: "no_change", action: "needs: owner(identity) duyệt bản nháp outreach" })).toBe("operator");
    expect(askOf({ outcome: "no_change", action: "needs: owner(money) raise the plan to 25 US$" })).toBe("owner");
    expect(ownerTag("needs: owner(convenience) restore the read token")).toBeNull();
    expect(ownerTag("Operator: grant read-only prod-postgres MCP to Kit")).toBeNull();
    const at = (action: string, outcome = "released") => askOf({ outcome, action });
    expect(at("Người vận hành khôi phục quyền đọc Watch cho runner")).toBe("operator");
    expect(at("Hand APP-104 to the Kit team: shared SQLite lock")).toBe("operator");
    expect(at("needs: owner(money) approve 49.000đ")).toBe("owner");
    expect(at("")).toBeNull();
    expect(at("Close the leftover Chrome tab", "no_change")).toBeNull(); // housekeeping
  });

  test("result.json `needs` puts the tag on the action; `done` / `rerun` are read for follow-up runs", () => {
    expect(tagAction("raise the plan", "owner(money)")).toBe("needs: owner(money) raise the plan");
    expect(tagAction("raise the plan", "owner:identity")).toBe("needs: owner(identity) raise the plan");
    expect(tagAction("toggle the switch", "owner(device)")).toBe("needs: owner(device) toggle the switch");
    expect(tagAction("restore the token", "operator")).toBe("restore the token");
    const dir = mkdtempSync(join(tmpdir(), "kit-result-"));
    mkdirSync(join(dir, ".autopilot"));
    const body = { summary: "s", action: "pay the invoice", needs: "owner(money)", done: ["R1", 5], rerun: ["bugfix"] };
    writeFileSync(join(dir, ".autopilot", "result.json"), JSON.stringify(body));
    expect(readResult(dir).action).toBe("needs: owner(money) pay the invoice");
    expect(readFollowup(dir)).toEqual({ done: ["R1"], rerun: ["bugfix"] });
    const now = Date.parse("2027-01-10T00:00:00Z");
    const waits = [
      { issue: "demo-7", until: "2027-01-11T12:00:00+01:00", note: "did the user's  app start?" },
      { issue: "DEMO-8", until: "2027-01-09T12:00:00Z", note: "over already" },
      { issue: "DEMO-9", until: "2027-02-09T12:00:00Z", note: "more than 14 days ahead" },
      { issue: "DEMO-10", until: "2027-01-11T12:00:00Z" },
    ];
    writeFileSync(join(dir, ".autopilot", "result.json"), JSON.stringify({ ...body, waits }));
    expect(readFollowup(dir, now).waits).toEqual([
      { issue: "DEMO-7", until: "2027-01-11T11:00:00.000Z", note: "did the user's app start?" },
    ]);
  });
});

describe("handoff of a finished run", () => {
  const ok = rec({ status: "ok", outcome: "released" });
  test("environmental failures are retried, real ones go to an agent fix, owner asks and repeats are shown", () => {
    for (const r of [
      rec({ status: "failed", outcome: "deploy_failed", detail: "scripts/release.sh exit 75" }),
      rec({ status: "failed", outcome: "precheck_failed", detail: "precheck exit 76: heavy queue full" }),
      rec({ status: "failed", outcome: "runner_error", detail: "database is locked" }),
      rec({ status: "failed", outcome: "deploy_failed", detail: "another release of this product is still going" }),
      rec({ status: "timeout", outcome: "timeout" }),
      rec({ status: "abandoned", outcome: "abandoned" }),
      rec({ status: "failed", outcome: "agent_error", detail: "agent command exit 1 (agent host lost the session)" }),
      rec({ status: "failed", outcome: "runner_error", detail: "fetch failed: ECONNRESET" }),
      // Forgejo refuses a PR the moved base conflicts with (or still checks) as HTTP 405 "Please try again later"
      rec({
        status: "failed",
        outcome: "merge_failed",
        detail:
          "kit forge pr merge 'https://git.example/o/p/pulls/253' --squash: exit 1: not-mergeable: POST /repos/o/p/pulls/253/merge: HTTP 405: Please try again later",
      }),
    ]) {
      expect(environmental(r)).toBe(true);
      expect(handoffOf(r, ok)).toBe("retry");
    }
    const real = rec({ status: "failed", outcome: "deploy_failed", detail: "ops/ship.sh exit 4" });
    expect(environmental(real)).toBe(false);
    expect(handoffOf(real, ok)).toBe("followup");
    expect(handoffOf(rec({ status: "failed", outcome: "gate_failed" }), null)).toBe("followup");
    // the retry or the fix did not help: the second failure in a row is shown
    expect(handoffOf(real, rec({ status: "failed", outcome: "deploy_failed", handoff: "retry" }))).toBe("");
    expect(handoffOf(rec({ status: "timeout", outcome: "timeout" }), rec({ status: "timeout" }))).toBe("");
    // the job's own check: only its exit code counts, and an empty precheck does not prove its failure fixed
    const check = rec({ status: "failed", outcome: "check_failed", detail: "exit 1 (check.sh): network timed out" });
    expect(handoffOf(check, ok)).toBe("followup");
    const empty = { code: 0, tail: "", runId: null, status: "skipped", outcome: "nothing_to_do" };
    expect([rerunProves(empty, check), rerunProves({ ...empty, status: "ok" }, check)]).toEqual([false, true]);
    // a weekly job: last week's failure is not "in a row", this week's gets its own re-run
    const lastWeek = rec({ status: "failed", outcome: "check_failed", started_at: T0 - 7 * 86_400_000 });
    expect(handoffOf(rec({ status: "failed", outcome: "check_failed", detail: "exit 75" }), lastWeek)).toBe("retry");
    // asks
    expect(handoffOf(rec({ outcome: "released", action: "restore WATCH_READ_TOKEN" }), ok)).toBe("followup");
    expect(handoffOf(rec({ outcome: "released", action: "needs: owner(money) top up" }), ok)).toBe("");
    expect(handoffOf(rec({ status: "failed", outcome: "x", action: "needs: owner(money) top up 20 US$" }), ok)).toBe(
      "",
    );
    // the follow-up job's own runs, skipped runs and plain successes are never handed off
    expect(handoffOf(rec({ kind: "followup", status: "failed", outcome: "gate_failed" }), ok)).toBe("");
    expect(handoffOf(rec({ status: "skipped", outcome: "busy" }), ok)).toBe("");
    expect(handoffOf(ok, ok)).toBe("");
  });

  test("hub word and chat severity: only an owner-tagged ask is needs you, with or without self-handling", () => {
    const op = rec({ outcome: "released", action: "restore the token", handoff: "followup" });
    expect([runResult(op), classify(op)]).toEqual(["ok", null]);
    const owner = rec({ outcome: "released", action: "needs: owner(money) raise the plan to 25 US$" });
    expect([runResult(owner), classify(owner)]).toEqual(["needs_you", "needs you"]);
    const failedOwner = rec({
      status: "failed",
      outcome: "deploy_failed",
      action: "needs: owner(money) top up 20 US$",
    });
    expect([runResult(failedOwner), classify(failedOwner)]).toEqual(["needs_you", "needs you"]);
    for (const handoff of ["retry", "followup"]) {
      const hidden = rec({ status: "failed", outcome: "deploy_failed", handoff });
      expect([runResult(hidden), classify(hidden)]).toEqual(["skipped", null]);
    }
    // a follow-up run that merged its work but left an ask is ok: the leftover is handed to the task's job
    const left = rec({ kind: "followup", outcome: "merged", action: "403 with the token", handoff: "left" });
    expect([runResult(left), classify(left)]).toEqual(["ok", null]);
    expect(runResult({ ...left, status: "failed", outcome: "gate_failed" })).toBe("failed");
    expect(runResult(rec({ status: "failed", outcome: "deploy_failed" }))).toBe("failed");
    // self-handling off (handed to the job's next run) or recorded without a handoff: an untagged ask never waits
    for (const handoff of ["next_run", ""]) {
      const untagged = rec({ outcome: "released", action: "restore the token", handoff });
      expect([runResult(untagged), classify(untagged)]).toEqual(["ok", null]);
    }
    // job proposals of a growth review: handed off, never the owner's decision
    const proposals = rec({
      kind: "growth",
      outcome: "no_merge",
      action: "1. Propose bugfix: check signup keeps first-touch tags. 2. Propose social-post: one Short a week.",
    });
    expect([runResult(proposals), classify(proposals)]).toEqual(["ok", null]);
    const ownerLine = { ...proposals, action: `${proposals.action} 3. needs: owner(money) raise the ads budget` };
    expect([runResult(ownerLine), classify(ownerLine)]).toEqual(["needs_you", "needs you"]);
    expect(waitsForOwner({ ...ownerLine, status: "skipped" })).toBe(false);
  });

  test("finishRun decides the handoff once from the job's previous run, only with self-handling on", () => {
    const s = settings();
    expect(s.followup).toBe(true);
    expect(s.jobs.map((j) => j.id)).toEqual(["bugfix", FOLLOWUP_JOB]);
    const ledger = Ledger.open(s.stateDir);
    try {
      const first = rec({ status: "failed", outcome: "deploy_failed", detail: "release.sh exit 75" });
      finishRun(ledger, s, first);
      expect(ledger.getRun(first.run_id)?.handoff).toBe("retry");
      const second = rec({ status: "failed", outcome: "deploy_failed", detail: "release.sh exit 75" });
      finishRun(ledger, s, second);
      expect(ledger.getRun(second.run_id)?.handoff).toBe("");
      expect(runResult(second)).toBe("failed");
      const ask = rec({ outcome: "released", action: "grant read-only DB access to the runner" });
      finishRun(ledger, s, ask);
      expect(runResult(ask)).toBe("ok");
      // the host runner's switch: a FOLLOWUP file in the state dir, unless the env says otherwise
      const byFile = join(dirname(s.stateDir), "byfile");
      mkdirSync(join(byFile, "state"), { recursive: true });
      writeFileSync(join(byFile, "state", "FOLLOWUP"), "on\n");
      const raw = { autopilot: { product: "demo", stateDir: join(byFile, "state"), jobs: ["bugfix" as const] } };
      expect(resolveSettings(raw, byFile, {}).followup).toBe(true);
      expect(resolveSettings(raw, byFile, { KIT_AUTOPILOT_FOLLOWUP: "0" }).followup).toBe(false);
      const off = settings(false);
      expect(off.jobs.map((j) => j.id)).toEqual(["bugfix"]);
      const l2 = Ledger.open(off.stateDir);
      const plain = rec({ outcome: "released", action: "grant access" });
      finishRun(l2, off, plain);
      // self-handling off: the untagged ask is the job's next run's (`openAsk`), not a wait for the owner
      expect([plain.handoff ?? "", runResult(plain)]).toEqual(["next_run", "ok"]);
      expect(openAsk(l2, "demo", plain.job, 0)?.run_id).toBe(plain.run_id);
      const tagged = rec({ outcome: "released", action: "needs: owner(money) pay the 25 US$ store fee" });
      finishRun(l2, off, tagged);
      expect([
        tagged.handoff ?? "",
        runResult(tagged),
        l2.reports("demo", 0, true).some((x) => x.id === tagged.run_id),
      ]).toEqual(["", "needs_you", true]);
      l2.close();
    } finally {
      ledger.close();
    }
  });
});

describe("follow-up work list", () => {
  test("open tasks: handed-off runs, legacy asks re-classified, owner asks and settled runs left out", () => {
    const s = settings();
    const ledger = Ledger.open(s.stateDir);
    try {
      // rule 18: only signal jobs (bugfix, support, release, a person's adhoc hand-off) get agent tasks
      // lineage (standard `security.md`): these asks come from runs of internal trust; tainted asks: trust.test.ts
      const legacy = rec({
        job: "insights",
        kind: "support",
        action: "Operator restores the Watch read token",
        trust: "internal",
      });
      const legacyOwner = rec({ job: "support", kind: "support", action: "needs: owner(money) refund R-1?" });
      const retry = rec({
        job: "release",
        kind: "release",
        status: "failed",
        outcome: "deploy_failed",
        handoff: "retry",
      });
      const fix = rec({
        job: "blog",
        kind: "release",
        status: "failed",
        outcome: "deploy_failed",
        handoff: "followup",
      });
      const op = rec({
        job: "triage",
        kind: "bugfix",
        outcome: "released",
        action: "grant MCP",
        handoff: "followup",
        trust: "internal",
      });
      const old = rec({ job: "web", kind: "custom", status: "failed", outcome: "gate_failed", handoff: "followup" });
      const newer = rec({ job: "web", kind: "custom", status: "ok", outcome: "merged" });
      const closed = rec({ job: "x", kind: "custom", outcome: "released", action: "do y", handoff: "followup" });
      for (const r of [legacy, legacyOwner, retry, fix, op, old, newer, closed]) ledger.upsertRun(r);
      expect(closeDecision(ledger, s, closed.run_id, "done by hand")).toHaveProperty("record");
      const { tasks, superseded } = openTasks(ledger, s);
      expect(tasks.map((t) => [t.run.job, t.type])).toEqual([
        ["insights", "operator"],
        ["release", "retry"],
        ["blog", "fix"],
        ["triage", "operator"],
      ]);
      expect(superseded.map((r) => r.run_id)).toEqual([old.run_id]);
      // a task the follow-up job could not settle: shown as a failure of its own job, and off the list
      const row = markUnsettled(ledger, s, tasks[0]!, "403 with the documented token");
      expect([row.job, row.status, runResult(row)]).toEqual(["insights", "failed", "failed"]);
      expect(openTasks(ledger, s).tasks.map((t) => t.run.job)).toEqual(["release", "blog", "triage"]);
      // a legacy ask replaced by a newer ok run of its job is no longer waiting on the hub
      ledger.upsertRun(rec({ job: "triage2", kind: "custom", action: "do z" }));
      ledger.upsertRun(rec({ job: "triage2", kind: "custom", outcome: "released" }));
      expect(openTasks(ledger, s).tasks.some((t) => t.run.job === "triage2")).toBe(false);
    } finally {
      ledger.close();
    }
  });

  test("a change parked on a red base: ONE fix task per red base commit, so the base gets fixed instead of idling", () => {
    const s = settings();
    const ledger = Ledger.open(s.stateDir);
    try {
      const red = (job: string, sha: string) =>
        rec({
          job,
          kind: "custom",
          status: "skipped",
          outcome: "base_red",
          detail: `main is red without this change at ${sha} (gate full failed: runtime); landed since this run's base: #990`,
          pr_url: "https://git.example/acme/demo/pull/12",
        });
      const older = red("handoff", "48e562656008"); // an earlier retry of the same parked change
      const newest = red("handoff", "48e562656008");
      const sibling = red("release", "48e562656008"); // another job parked on the same red commit
      for (const r of [older, newest, sibling]) ledger.upsertRun(r);
      const { tasks } = openTasks(ledger, s);
      expect(tasks.map((t) => [t.run.run_id, t.type])).toEqual([[sibling.run_id, "fix"]]);
      const line = taskLines(s, tasks);
      expect(line).toContain("red base: main fails its gate without this run's change");
      expect(line).toContain("Fix main itself");
      // the follow-up took it (settled or not): the same red commit is never a task again
      markUnsettled(ledger, s, tasks[0]!, "fix not proven");
      expect(openTasks(ledger, s).tasks).toEqual([]);
      // a newer red commit is new work; a later real run of the job (it landed) ends the wait
      const again = red("handoff", "aaaaaaa12345");
      ledger.upsertRun(again);
      expect(openTasks(ledger, s).tasks.map((t) => t.run.run_id)).toEqual([again.run_id]);
      ledger.upsertRun(rec({ job: "handoff", kind: "custom", outcome: "released" }));
      expect(openTasks(ledger, s).tasks).toEqual([]);
    } finally {
      ledger.close();
    }
  });

  test("a leftover the follow-up could not finish is handed to its job's next run, failing only when it repeats", () => {
    const s = settings();
    const ledger = Ledger.open(s.stateDir);
    try {
      const ask = rec({
        job: "bugfix",
        outcome: "released",
        action: "verify the blog after the stable release",
        handoff: "followup",
        trust: "internal", // lineage: an internal run's ask (tainted asks: trust.test.ts)
      });
      ledger.upsertRun(ask);
      const [task] = openTasks(ledger, s).tasks;
      const row = handOff(
        ledger,
        s,
        task!,
        "verify the blog once website-live has 3c6d064",
        "still open after follow-up",
      );
      // the job is not failing on a wait: ok, handed to its next run, off the follow-up's list
      expect([row.status, row.outcome, row.handoff, runResult(row)]).toEqual(["ok", "handed_off", "next_run", "ok"]);
      expect(openTasks(ledger, s).tasks).toEqual([]);
      // the job's next run gets the leftover in its prompt, also with self-handling on
      expect(openAsk(ledger, "demo", "bugfix", 0, true)?.action).toBe("verify the blog once website-live has 3c6d064");
      expect(openAsk(ledger, "demo", "bugfix", 0, true)?.run_id).toBe(row.run_id);
      // a later ok run of the job carries it out: nothing open any more
      ledger.upsertRun(rec({ job: "bugfix", outcome: "released", started_at: Date.now() + 1000 }));
      expect(openAsk(ledger, "demo", "bugfix", 0, true)).toBeNull();
      // a leftover handed on HANDOFF_LIMIT times in three days is a real failure of the job again
      for (let i = 0; i < HANDOFF_LIMIT - 1; i++) {
        const again = rec({
          job: "bugfix",
          outcome: "released",
          action: "x",
          handoff: "followup",
          started_at: Date.now() + 2000 + i,
        });
        ledger.upsertRun(again);
        handOff(ledger, s, { run: again, type: "operator" }, "x", "still open");
      }
      const last = rec({
        job: "bugfix",
        outcome: "released",
        action: "x",
        handoff: "followup",
        started_at: Date.now() + 9000,
      });
      ledger.upsertRun(last);
      const failed = handOff(ledger, s, { run: last, type: "operator" }, "x", "still open");
      expect([failed.status, failed.outcome, runResult(failed)]).toEqual(["failed", "followup_stuck", "failed"]);
    } finally {
      ledger.close();
    }
  });

  test("the hub's own hand-offs never add a second failure; other asks keep their limit", () => {
    const s = settings();
    const ledger = Ledger.open(s.stateDir);
    try {
      let at = Date.now();
      const ask = (action: string) => {
        const run = rec({
          job: "handoff",
          kind: "adhoc",
          outcome: "handed_off",
          action,
          handoff: "followup",
          started_at: at++,
        });
        ledger.upsertRun(run);
        return handOff(ledger, s, { run, type: "operator" }, "nothing to do before tomorrow", "still open").outcome;
      };
      for (let i = 0; i < HANDOFF_LIMIT + 2; i++)
        expect(ask("From Hub self-heal / hub-heal:bugfix")).toBe("handed_off");
      for (let i = 0; i < HANDOFF_LIMIT; i++) expect(ask("rotate the read token")).toBe("handed_off");
      expect(ask("rotate the read token")).toBe("followup_stuck");
    } finally {
      ledger.close();
    }
  });

  test("a dated check blocks the issue with its time under the job that took it", () => {
    const s = settings();
    const ledger = Ledger.open(s.stateDir);
    try {
      const project = s.watch.project.toUpperCase();
      ledger.upsertRun(rec({ job: "bugfix-urgent", kind: "bugfix", outcome: "no_change", issues: [`${project}-7`] }));
      const until = new Date(Date.now() + 86_400_000).toISOString();
      const waits = [`${project}-7`, `${project}-8`, "OTHER-1"].map((issue) => ({ issue, until, note: "ask again" }));
      const run = rec({ job: "ops-followup", kind: "followup", followup: { done: [], rerun: [], waits } });
      bookChecks(ledger, s, run);
      const sent = ledger
        .pending(Date.now() + 1000)
        .map((x) => JSON.parse(x.payload) as { issue: string; body: object });
      expect(sent.map((x) => [x.issue, x.body])).toEqual([
        [
          `${project}-7`,
          {
            state: "blocked",
            actor: `${s.product}-bugfix-urgent@${s.host}`,
            note: `waits for a check at ${until}: ask again`,
            eta: until,
          },
        ],
        [
          `${project}-8`,
          {
            state: "blocked",
            actor: `${s.product}-ops-followup@${s.host}`,
            note: `waits for a check at ${until}: ask again`,
            eta: until,
            force: true,
          },
        ],
      ]);
    } finally {
      ledger.close();
    }
  });

  test("an empty precheck on the re-run proves only a failure that stopped before its deploy", () => {
    const skipped = { code: 0, tail: "", runId: "R", status: "skipped", outcome: "nothing_to_do" };
    // push failed after a green gate (urgent issue since fixed by the follow-up): nothing left to fail on
    const push = rec({ status: "failed", outcome: "runner_error", phases: { worktree: 3, agent: 533, gate: 577 } });
    expect(rerunProves(skipped, push)).toBe(true);
    // merged, then the deploy failed: an empty precheck says nothing about the unshipped fix
    const deploy = rec({ status: "failed", outcome: "deploy_failed", phases: { gate: 176, deploy: 0 } });
    expect(rerunProves(skipped, deploy)).toBe(false);
    expect(rerunProves(skipped)).toBe(false); // a release job re-run for another job's failure
    expect(rerunProves({ ...skipped, outcome: "busy" }, push)).toBe(false);
    expect(rerunProves({ ...skipped, status: "ok", outcome: "released" }, deploy)).toBe(true);
    expect(rerunProves({ ...skipped, code: 1 }, push)).toBe(false);
  });
});

describe("several hand-offs to one job", () => {
  test("the job's next run sees every open handed task, oldest first, until a later run or a close settles it", () => {
    const s = settings();
    const ledger = Ledger.open(s.stateDir);
    try {
      const hand = (action: string) => {
        // a task recorded for the job (`record --ask`): a row, not an agent run of the job
        const src = rec({
          job: "bugfix",
          kind: "adhoc",
          sessions: 0,
          outcome: "handed_off",
          action,
          handoff: "followup",
        });
        ledger.upsertRun(src);
        const row = handOff(
          ledger,
          s,
          { run: src, type: "operator" },
          `${action} (left)`,
          "still open",
          src.started_at + 100,
        );
        return row;
      };
      const first = hand("check the store listing");
      const second = hand("re-run the sitemap ping");
      const open = openAsks(ledger, "demo", "bugfix", 0, true);
      expect(open.map((r) => r.run_id)).toEqual([first.run_id, second.run_id]);
      const job = s.jobs.find((j) => j.id === "bugfix")!;
      const asks = open.map((r) => ({ runId: r.run_id, action: r.action }));
      const prompt = buildPrompt(s, job, { runId: "R9", briefing: "", deadline: Date.now(), asks });
      expect(prompt).toContain("open asks (2, oldest first)");
      expect(prompt.indexOf("check the store listing (left)")).toBeLessThan(
        prompt.indexOf("re-run the sitemap ping (left)"),
      );
      // closing one leaves the other open
      expect(closeDecision(ledger, s, first.run_id, "done by hand", second.started_at + 10)).toHaveProperty("record");
      expect(openAsks(ledger, "demo", "bugfix", 0, true).map((r) => r.run_id)).toEqual([second.run_id]);
      // a later real ok run of the job had them in its prompt: nothing open any more
      ledger.upsertRun(rec({ job: "bugfix", outcome: "released", started_at: second.started_at + 5000 }));
      expect(openAsks(ledger, "demo", "bugfix", 0, true)).toEqual([]);
    } finally {
      ledger.close();
    }
  });
});

test("a macOS privacy switch the host can click is the follow-up job's; password sheets go to the Mac's own agent", () => {
  const read = (name: string) =>
    readFileSync(join(dirname(new URL(import.meta.url).pathname), "prompts", `${name}.md`), "utf8").replace(
      /\s+/g,
      " ",
    );
  const followup = read("followup");
  for (const rule of ["do it first", "add the app by its path", "prove it with the check that needed it"])
    expect(followup).toContain(rule);
  expect(followup).toContain("never type it yourself: hand the exact task to the agent the host documents on that Mac");
  expect(followup).toContain("only when that agent reports it cannot");
  expect(read("_shared")).toContain("even behind a password sheet, is the follow-up job's first");
});

test("growth decides and logs; no job silently undoes a logged decision; a 0 or a drop needs the data check", () => {
  const read = (name: string) =>
    readFileSync(join(dirname(new URL(import.meta.url).pathname), "prompts", `${name}.md`), "utf8").replace(
      /\s+/g,
      " ",
    );
  const shared = read("_shared");
  for (const rule of [
    "read `docs/growth-decisions.md` before you touch how or how much a channel posts",
    "Never silently undo one, also when a task asks to",
    "add a `counter: <id>` entry with your evidence",
    "the next growth run decides again",
    "`growth-decision: <id> <the change>`",
    "a failed data check means no change",
    "Only a platform penalty",
  ])
    expect(shared).toContain(rule);
  expect(shared).not.toContain("`proposal: <the change>`");
  const followup = read("followup");
  expect(followup).toContain("is applied only with its entry in `docs/growth-decisions.md`");
  expect(followup).toContain("never undo a logged decision, add a `counter:` entry instead");
  expect(followup).not.toContain("`proposal: <the change>`");
  const growth = read("growth");
  for (const rule of [
    "decide what to change, apply it and log why",
    "`slowed`, lower its cadence",
    "`paused` at once", // a platform penalty still pauses at once
    "changes nothing before the data check",
    "`docs/growth-decisions.md` (rule 24 format; never edit old ones)",
    "`growth-decision: <id> <change>`",
    "Weigh each `counter:` again",
  ])
    expect(growth).toContain(rule);
  expect(growth).not.toContain("propose a lower cadence");
});
