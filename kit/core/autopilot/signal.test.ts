import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bugfixPrecheck } from "./src/bugfix-precheck.ts";
import { resolveSettings } from "./src/config.ts";
import { featurePrecheck } from "./src/feature-precheck.ts";
import { openTasks, toDigest } from "./src/followup.ts";
import { agedOpen, fileBreach } from "./src/issue-age.ts";
import { Ledger } from "./src/ledger.ts";
import { urgentIssueOf } from "./src/pipeline.ts";
import { digest } from "./src/report.ts";
import { agedIssues, applyCap, attempts, claimable, fromRealUser, type SignalReport } from "./src/signal.ts";
import type { RunRecord } from "./src/types.ts";
import { urgentPrecheck } from "./src/urgent-precheck.ts";

// Owner rule (autopilot.md rule 18): maintenance opens an agent only on a real user's signal; an issue gets at most
// two agent runs a week; asks of jobs that act on no signal go to the digest, never to an agent session.

let seq = 0;
const T0 = Date.now() - 3600_000;
const rec = (over: Partial<RunRecord>): RunRecord => ({
  run_id: `S${String(++seq).padStart(4, "0")}`,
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

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

/** A watch that answers /v1/urgent with `urgent` and /v1/sql with one row per real issue. */
const fakeWatch = (urgent: string[], real: [number, string, number][]): typeof fetch =>
  (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes("/v1/urgent")) return Response.json({ issues: urgent.map((short_id) => ({ short_id })) });
    if (u.endsWith("/v1/sql")) return Response.json({ rows: real.map(([id, t, n]) => [id, t, null, n]) });
    return new Response("", { status: 404 });
  }) as typeof fetch;

describe("real-signal gates", () => {
  test("urgent precheck: only urgent issues that hit a real user, at most 2 agent runs each, then the digest", async () => {
    const stateDir = tmp("kit-signal-");
    const w = { url: "http://watch.test", project: "demo", token: "t" };
    const f = { stateDir, product: "demo" };
    // urgent, but its errors hit no real user (our own monitor): no session
    const none = await urgentPrecheck(w, [], fakeWatch(["DEMO-7"], []), [], f);
    expect(none.code).toBe(1);
    // a real user hit DEMO-8: the run is told to claim that one, not the unreal DEMO-7
    const real = await urgentPrecheck(w, [], fakeWatch(["DEMO-7", "DEMO-8"], [[8, "boom", 3]]), [], f);
    expect([real.code, urgentIssueOf(real.line)]).toEqual([0, "DEMO-8"]);
    // two agent runs already worked on DEMO-8 this week: no third, listed in the owner's digest
    const ledger = Ledger.open(stateDir);
    for (let i = 0; i < 2; i++) ledger.upsertRun(rec({ issues: ["DEMO-8"], started_at: Date.now() - 3600_000 }));
    const capped = await urgentPrecheck(w, [], fakeWatch(["DEMO-8"], [[8, "boom", 3]]), [], f);
    expect(capped.code).toBe(1);
    expect(capped.line).toContain("DEMO-8 after 2 runs");
    const s = resolveSettings({ autopilot: { product: "demo", stateDir, jobs: ["bugfix"] } }, tmp("kit-sigrepo-"), {});
    const sent = await digest(ledger, s, { now: Date.now() });
    expect(sent?.text ?? "").toContain("DEMO-8");
    // a health URL that fails is a real outage: no issue read needed
    const down = await urgentPrecheck(
      w,
      ["http://health.test"],
      (async () => new Response("", { status: 503 })) as never,
      [],
      f,
    );
    expect(down.code).toBe(0);
    expect(applyCap(stateDir, "demo", [{ id: "DEMO-9", title: "", users: 1, state: null }]).open).toHaveLength(1);
    ledger.close();
  });

  test("urgent precheck: an urgent issue without a user gets its run once nobody took it for 15 min, under the cap", async () => {
    const stateDir = tmp("kit-untaken-");
    const w = { url: "http://watch.test", project: "demo", token: "t" };
    const [now, min] = [1_800_000_000_000, 60_000];
    using db = new Database(":memory:");
    db.run(
      "create table issues (id integer, title text, status text, work_state text, users_seen integer, urgent text, urgent_at integer)",
    );
    db.run("create table errors (issue_id integer, distinct_id text, ts integer)");
    db.run("create table events (distinct_id text, ts integer, non_user text)");
    const add = (id: number, state: string | null, ago: number) =>
      db.run("insert into issues values (?, 'refused', 'unresolved', ?, 0, 'regression', ?)", [
        id,
        state,
        now - ago * min,
      ]);
    add(7, null, 14); // regressed after a close without a recorded fix, no user behind it
    add(8, "claimed", 300);
    const watch = (async (url: string | URL | Request, init?: RequestInit) =>
      String(url).includes("/v1/urgent")
        ? Response.json({ issues: [{ short_id: "DEMO-7" }, { short_id: "DEMO-8" }] })
        : Response.json({ rows: db.query(JSON.parse(String(init?.body)).query).values() })) as typeof fetch;
    const ask = (at: number) => urgentPrecheck(w, [], watch, [], { stateDir, product: "demo", now: at });
    expect((await ask(now)).code).toBe(1);
    const owed = await ask(now + min);
    expect([owed.code, urgentIssueOf(owed.line), owed.issues]).toEqual([0, "DEMO-7", ["DEMO-7"]]);
    // two runs worked on it: no third, noted for its owner
    const ledger = Ledger.open(stateDir);
    for (let i = 0; i < 2; i++) ledger.upsertRun(rec({ issues: ["DEMO-7"], started_at: now - min }));
    ledger.close();
    const held = await ask(now + min);
    expect([held.code, held.line]).toEqual([1, expect.stringContaining("DEMO-7 after 2 runs")]);
  });

  test("an issue a run was given counts as an attempt; an open PR of an earlier run holds it (default precheck too)", async () => {
    const stateDir = tmp("kit-claim-");
    const ledger = Ledger.open(stateDir);
    const pr = "https://git.example/acme/demo/pull/3";
    const at = Date.now() - 3600_000;
    ledger.upsertRun(rec({ inputs: ["DEMO-9", "DEMO-5"], pr_url: pr, outcome: "pr_open", started_at: at }));
    // this PR fixes DEMO-6 only: DEMO-4 was read too, but the PR is not its
    ledger.upsertRun(rec({ issues: ["DEMO-6"], inputs: ["DEMO-6", "DEMO-4"], pr_url: `${pr}1`, started_at: at }));
    expect(["DEMO-9", "DEMO-6", "DEMO-4", "DEMO-1"].map((i) => attempts(stateDir, "demo", i, 0))).toEqual([1, 1, 1, 0]);
    const split = await claimable(stateDir, "demo", ["DEMO-9", "DEMO-4", "DEMO-6", "DEMO-1"], async () => true);
    expect([split.open, split.held.map((h) => h.id)]).toEqual([
      ["DEMO-4", "DEMO-1"],
      ["DEMO-9", "DEMO-6"],
    ]);
    const s = resolveSettings(
      { autopilot: { product: "demo", stateDir, jobs: ["bugfix"] } },
      tmp("kit-claimrepo-"),
      {},
    );
    const watched = { ...s, watch: { ...s.watch, url: "http://watch.test", project: "demo" } };
    const ask = (isOpen: boolean, reports: SignalReport[] = []) =>
      bugfixPrecheck(
        watched,
        { WATCH_TOKEN: "t", FEEDBACK_APP_ID: "demo" },
        {
          fetcher: fakeWatch([], [[9, "boom", 1]]),
          reports: async () => ({ reports, classify: () => null }),
          isOpen: async () => isOpen,
        },
      );
    const held = await ask(true);
    expect([held.code, held.line]).toEqual([1, expect.stringContaining(`DEMO-9 waits on its open PR ${pr}`)]);
    // a user's report behind it still gets its run
    const report = { id: "report-aa", kind: "bug", status: "new", created_at: at };
    expect((await ask(true, [report])).code).toBe(0);
    expect((await ask(false)).line).toContain("KIT_INPUT_ISSUES: DEMO-9");
    ledger.close();
  });

  test("a ledger of an older runner (no inputs column) still counts attempts", () => {
    const stateDir = tmp("kit-oldledger-");
    const db = new Database(join(stateDir, "ledger.db"));
    db.exec(
      "create table runs (run_id text, product text, started_at integer, sessions integer, issues text, pr_url text)",
    );
    db.exec(`insert into runs values ('A', 'demo', ${Date.now()}, 1, '["DEMO-9"]', null)`);
    db.close();
    expect(attempts(stateDir, "demo", "DEMO-9", 0)).toBe(1);
  });

  test("owed issues: a failed fix is urgent without a real user; an issue open > 2 h with nobody on it starts bugfix", async () => {
    const stateDir = tmp("kit-owed-");
    const w = { url: "http://watch.test", project: "demo", token: "t" };
    const f = { stateDir, product: "demo" };
    // a watch whose only open issues are a failed fix (DEMO-7) and an old unowned server error (DEMO-9), no real user
    let aged: unknown[][] = [];
    const watch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/v1/urgent")) return Response.json({ issues: [{ short_id: "DEMO-7" }] });
      const q = String(JSON.parse(String(init?.body ?? "{}")).query ?? "");
      if (q.includes("work_state = 'fix_failed' and id in"))
        return Response.json({ rows: [[7, "svc", "fix_failed", 0]] });
      if (q.includes("json_extract(work")) return Response.json({ rows: aged });
      return Response.json({ rows: [] });
    }) as typeof fetch;
    const urgent = await urgentPrecheck(w, [], watch, [], f);
    expect([urgent.code, urgentIssueOf(urgent.line)]).toEqual([0, "DEMO-7"]);
    const s = resolveSettings({ autopilot: { product: "demo", stateDir, jobs: ["bugfix"] } }, tmp("kit-owedrepo-"), {});
    const env = { WATCH_TOKEN: "t", FEEDBACK_APP_ID: "demo" };
    const quiet = await bugfixPrecheck({ ...s, watch: { ...s.watch, url: w.url, project: "demo" } }, env, {
      fetcher: watch,
      reports: async () => null,
    });
    expect(quiet.code).toBe(1);
    aged = [[9, "Failed query", null, 0]];
    const owed = await bugfixPrecheck({ ...s, watch: { ...s.watch, url: w.url, project: "demo" } }, env, {
      fetcher: watch,
      reports: async () => null,
    });
    expect(owed.code).toBe(0);
    expect(owed.line).toContain("KIT_INPUT_ISSUES: DEMO-9");
    // the unowned cutoff is 2 h (kit-sla wakes the bugfix job then; this precheck must name the issue to that run)
    let sent = "";
    const spy = (async (_u: string | URL | Request, init?: RequestInit) => {
      sent = String(JSON.parse(String(init?.body ?? "{}")).query ?? "");
      return Response.json({ rows: [] });
    }) as typeof fetch;
    await agedIssues(w, { fetcher: spy, now: 1_800_000_000_000 });
    expect(sent).toContain(`coalesce(opened_at, first_seen) < ${1_800_000_000_000 - 2 * 3600_000}`);
    // an issue our own run gave up on is nobody's work after 2 h; one blocked by a person stays with that person
    const db = new Database(":memory:");
    db.run(
      "create table issues (id integer, title text, status text, work_state text, work_owner text, work text, users_seen integer, opened_at integer, first_seen integer)",
    );
    const blocked = (id: number, owner: string, at: number, eta?: number) =>
      db.run("insert into issues values (?, 'x', 'unresolved', 'blocked', ?, ?, 0, 0, 0)", [
        id,
        owner,
        JSON.stringify({ updated_at: at, eta }),
      ]);
    blocked(1, "demo-bugfix-urgent@host", 1_800_000_000_000 - 3 * 3600_000);
    blocked(2, "demo-bugfix-urgent@host", 1_800_000_000_000 - 3600_000);
    blocked(3, "ada@laptop", 0);
    // a dated check: left alone until 2 h after its time; a date more than 14 days ahead holds nothing
    const [t, h] = [1_800_000_000_000, 3600_000];
    blocked(4, "demo-bugfix@host", t - 5 * h, t + 20 * h);
    blocked(5, "demo-bugfix@host", t - 5 * h, t - h);
    blocked(6, "demo-bugfix@host", t - 5 * h, t - 3 * h);
    blocked(7, "demo-bugfix@host", t - 5 * h, t + 20 * 24 * h);
    expect(
      db
        .query<{ id: number }, []>(sent)
        .all()
        .map((r) => r.id),
    ).toEqual([1, 6, 7]);
  });

  test("feature precheck: a real user's idea or the issue book; team, internal and test reports are not", async () => {
    const r = (over: Partial<SignalReport>): SignalReport => ({
      id: `fb-${++seq}`,
      kind: "idea",
      status: "new",
      created_at: 0,
      ...over,
    });
    const team = ["d3e2"];
    expect(fromRealUser(r({ internal: true }), team)).toBe(false);
    expect(fromRealUser(r({ install_id: "d3e2e121-aaaa" }), team)).toBe(false);
    expect(fromRealUser(r({ status: "wont_fix" }), team)).toBe(false);
    expect(fromRealUser(r({ install_id: "57bc" }), team)).toBe(true);
    const env = { KIT_PRODUCT: "demo", KIT_TEAM_INSTALLS: "d3e2", KIT_HOST_ENV: "/nonexistent" };
    const reports = (list: SignalReport[]) => async () => ({ reports: list, classify: () => null });
    const repo = tmp("kit-feat-");
    const only = (list: SignalReport[]) => featurePrecheck(repo, env, { reports: reports(list) });
    expect((await only([r({ install_id: "d3e2e121" }), r({ kind: "bug" })])).code).toBe(1);
    expect((await only([r({ kind: "question", status: "triaged" })])).code).toBe(1); // the support job's
    expect((await only([r({})])).code).toBe(0);
    mkdirSync(join(repo, "ops"));
    writeFileSync(
      join(repo, "ops", "issues.json"),
      JSON.stringify([{ id: "F-1", kind: "feature", user_request: true, status: "idea" }]),
    );
    expect((await only([])).code).toBe(0);
  });

  test("follow-up: retries for every job, agent work only for signal jobs, the rest to the digest", () => {
    const repo = tmp("kit-fu-");
    const autopilot = {
      product: "demo",
      stateDir: join(repo, "state"),
      followup: true,
      jobs: ["bugfix" as const, "feature" as const],
    };
    const s = resolveSettings({ autopilot }, repo, {});
    const ledger = Ledger.open(s.stateDir);
    const growthAsk = rec({ job: "growth", kind: "growth", action: "carry out the funnel fix", handoff: "followup" });
    const featFail = rec({
      job: "feature",
      kind: "feature",
      status: "failed",
      outcome: "gate_failed",
      handoff: "followup",
    });
    const featRetry = rec({ job: "feature2", kind: "feature", status: "failed", outcome: "timeout", handoff: "retry" });
    const bugFail = rec({
      job: "bugfix",
      kind: "bugfix",
      status: "failed",
      outcome: "deploy_failed",
      handoff: "followup",
    });
    for (const r of [growthAsk, featFail, featRetry, bugFail]) ledger.upsertRun(r);
    const { tasks, digest: handed } = openTasks(ledger, s);
    // decision layer (`security.md` rule 5): the bugfix run read outsiders' text, so its failure gets a plain re-run,
    // not a session with the host's permissions
    expect(tasks.map((t) => [t.run.job, t.type])).toEqual([
      ["feature2", "retry"],
      ["bugfix", "retry"],
    ]);
    expect(handed.map((t) => t.run.job).sort()).toEqual(["feature", "growth"]);
    for (const t of handed) toDigest(ledger, s, t);
    expect(openTasks(ledger, s).digest).toHaveLength(0);
    ledger.close();
  });

  test("issue age: an issue open > 24 h becomes ONE follow-up task a day; an older watch cannot tell", async () => {
    const repo = tmp("kit-age-");
    const s0 = resolveSettings(
      { autopilot: { product: "demo", stateDir: join(repo, "state"), followup: true, jobs: ["bugfix"] } },
      repo,
      {},
    );
    const s = { ...s0, watch: { ...s0.watch, url: "http://watch.test", project: "demo" } };
    const env = { WATCH_TOKEN: "t" };
    const answer = (body: unknown) => (async () => Response.json(body)) as unknown as typeof fetch;
    const item = { project: "demo", short_id: "DEMO-4", title: "x", work_state: null, owner: null, open_for_s: 90000 };
    expect((await agedOpen(s, env, answer({ apps: [] }))).code).toBe(2);
    expect((await agedOpen(s, env, answer({ open_over_24h_issues: [] }))).code).toBe(0);
    const c = await agedOpen(s, env, answer({ open_over_24h_issues: [item, { ...item, project: "other" }] }));
    expect([c.code, c.issues.length, c.line]).toEqual([1, 1, "issue age: 1 open > 24 h: DEMO-4 25h none"]);
    const ledger = Ledger.open(s.stateDir);
    const now = Date.now();
    const id = fileBreach(ledger, s, c, now);
    expect(id).toBeTruthy();
    expect(fileBreach(ledger, s, c, now + 60_000)).toBe(id); // same day: the same task
    const run = ledger.getRun(id as string);
    expect(run).toMatchObject({ job: "bugfix", handoff: "followup" });
    expect(run?.action).toContain("DEMO-4");
    expect(fileBreach(ledger, s, { ...c, code: 0, issues: [] }, now)).toBeNull();
    ledger.close();
  });

  test("a booked check holds the daily handoff and scheduled bugfix only until its grace ends", async () => {
    const repo = tmp("kit-age-wait-");
    const s0 = resolveSettings({ autopilot: { product: "demo", stateDir: join(repo, "state") } }, repo, {});
    const s = { ...s0, watch: { ...s0.watch, url: "http://watch.test", project: "demo" } };
    const env = { WATCH_TOKEN: "t" };
    const [now, hour] = [1_800_000_000_000, 3600_000];
    const item = {
      project: "demo",
      short_id: "DEMO-4",
      title: "x",
      work_state: "blocked",
      owner: "demo-bugfix@h",
      open_for_s: 90000,
    };
    using db = new Database(":memory:");
    db.run(
      "create table issues (id integer, title text, status text, work_state text, work_owner text, work text, users_seen integer, opened_at integer, first_seen integer)",
    );
    db.run("create table errors (issue_id integer, distinct_id text, ts integer)");
    db.run("create table events (distinct_id text, ts integer, non_user text)");
    db.run("insert into errors values (4, 'user', ?)", [now - 6 * hour]);
    db.run("insert into events values ('user', ?, null)", [now - 6 * hour]);
    db.run("insert into issues values (4, 'x', 'unresolved', 'blocked', ?, ?, 1, 0, 0)", [
      item.owner,
      JSON.stringify({ updated_at: now - 5 * hour, eta: now + hour }),
    ]);
    const fetcher = (async (url: string, init?: RequestInit) => {
      if (url.includes("/v1/fixes")) return Response.json({ open_over_24h_issues: [item] });
      return Response.json({ rows: db.query(JSON.parse(String(init?.body)).query).values() });
    }) as typeof fetch;
    for (const [at, expectCode] of [
      [now, 0],
      [now + 2 * hour, 0],
      [now + 4 * hour, 1],
    ] as const) {
      expect((await agedOpen(s, env, fetcher, at)).code).toBe(expectCode);
      expect((await bugfixPrecheck(s, env, { fetcher, now: at, reports: async () => null })).code).toBe(
        expectCode === 0 ? 1 : 0,
      );
    }
    const unavailable = (async (url: string, init?: RequestInit) =>
      url.endsWith("/v1/sql") ? new Response(null, { status: 503 }) : fetcher(url, init)) as typeof fetch;
    expect((await agedOpen(s, env, unavailable, now)).code).toBe(1);
  });

  test("a bugfix or feature job gets its real-signal precheck only when the vendored file exists", () => {
    const repo = tmp("kit-gate-");
    const jobs = [
      { id: "feature", kind: "feature" as const },
      { id: "own", kind: "bugfix" as const, precheck: null },
    ];
    const before = resolveSettings(
      { autopilot: { product: "demo", jobs, followup: false, stateDir: join(repo, "st") } },
      repo,
      {},
    );
    expect(before.jobs.map((j) => j.precheck)).toEqual([null, null]);
    mkdirSync(join(repo, "kit", "core", "autopilot", "src"), { recursive: true });
    for (const f of ["feature-precheck.ts", "bugfix-precheck.ts"])
      writeFileSync(join(repo, "kit", "core", "autopilot", "src", f), "");
    const after = resolveSettings(
      { autopilot: { product: "demo", jobs, followup: false, stateDir: join(repo, "st") } },
      repo,
      {},
    );
    expect(after.jobs.map((j) => j.precheck)).toEqual(["bun kit/core/autopilot/src/feature-precheck.ts", null]);
  });
});
