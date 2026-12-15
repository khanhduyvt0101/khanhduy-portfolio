import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shadowDiff } from "./src/fleet/cli.ts";
import { firings, nextFiring, parseCron } from "./src/fleet/cron.ts";
import {
  type CheckIn,
  computeBreakers,
  type Deps,
  dispatch,
  emitFleetEvent,
  fleetEventItem,
  reap,
  runLane,
  schedulerCounts,
} from "./src/fleet/engine.ts";
import { entryKind, laneOf, makeEntry, priorityOf } from "./src/fleet/lanes.ts";
import { type Manifest, type Owners, openQueue, writeManifest } from "./src/fleet/state.ts";
import { interruptedByHost } from "./src/pipeline.ts";
import { recurringClaimed, STALE_CLAIM_MS } from "./src/signal.ts";

const T = (s: string) => Date.parse(s);

describe("fleet cron", () => {
  test("lists, ranges, steps, names and day-of-week 7", () => {
    const c = parseCron("7,37 */2 * * mon-fri");
    expect(
      firings(c, T("2026-12-14T00:00:00Z"), T("2026-12-14T03:00:00Z")).map((t) => new Date(t).toISOString()),
    ).toEqual([
      "2026-12-14T00:07:00.000Z",
      "2026-12-14T00:37:00.000Z",
      "2026-12-14T02:07:00.000Z",
      "2026-12-14T02:37:00.000Z",
    ]);
    expect(nextFiring(parseCron("10 0 * * 7"), T("2026-12-15T12:00:00Z"))).toBe(T("2026-12-20T00:10:00Z"));
    expect(nextFiring(parseCron("37 19 * * 1,3,5"), T("2026-12-15T12:00:00Z"))).toBe(T("2026-12-16T19:37:00Z"));
    // day of month and day of week both restricted: either matches (classic cron)
    expect(nextFiring(parseCron("0 0 1 * 1"), T("2026-12-15T12:00:00Z"))).toBe(T("2026-12-21T00:00:00Z"));
    expect(() => parseCron("61 * * * *")).toThrow();
  });
});

describe("fleet lanes", () => {
  test("kinds and lanes", () => {
    expect(entryKind("bugfix-urgent", { "bugfix-urgent": "bugfix" })).toBe("bugfix-urgent");
    expect(entryKind("service-care-urgent", { "service-care-urgent": "custom" })).toBe("bugfix-urgent");
    expect(entryKind("ops-followup", { "ops-followup": "followup" })).toBe("ops-followup");
    expect(entryKind("templates", { templates: "custom" })).toBe("templates");
    expect(entryKind("ios-release", {})).toBe("release");
    expect(laneOf("bugfix")).toBe("care");
    expect(laneOf("search")).toBe("growth");
    expect(laneOf("templates")).toBe("custom");
    expect(laneOf("bugfix", { platform: true })).toBe("platform");
    expect(laneOf("digest", { platform: true })).toBe("digest");
    expect(laneOf("blog", { lane: "custom" })).toBe("custom");
  });
});

function host(products: Record<string, [string, string, string][]>, owners: Owners) {
  const dir = mkdtempSync(join(tmpdir(), "kit-fleet-"));
  const m: Manifest = { version: 1, generatedAt: "", products: {} };
  for (const [p, list] of Object.entries(products))
    m.products[p] = {
      repo: join(dir, p),
      entries: list.map(([job, kind, cron]) =>
        makeEntry(p, `${p}-${job}`, cron, join(dir, `kit-ap-${p}-${job}.sh`), { [job]: kind }),
      ),
    };
  writeManifest(dir, m);
  mkdirSync(join(dir, "fleet"), { recursive: true });
  writeFileSync(join(dir, "fleet", "owners.json"), JSON.stringify(owners));
  return dir;
}

function fakeDeps(now: { t: number }, units: string[] = [], env: Record<string, string> = {}) {
  const started: string[] = [];
  const checks: CheckIn[] = [];
  const deps: Deps = {
    now: () => now.t,
    env: { KIT_MAX_AGENT_RUNS: "6", KIT_HOST_ENV: "/nonexistent", ...env },
    units: () => units,
    start: (shim) => {
      started.push(shim.replace(/.*kit-ap-/, "").replace(/\.sh$/, ""));
      return { code: 0, out: "" };
    },
    checkIn: async (c) => {
      checks.push(...c);
      return true;
    },
    log: () => {},
  };
  return { deps, started, checks };
}

const leases = (dir: string, n: number) => {
  mkdirSync(join(dir, "leases"), { recursive: true });
  for (let i = 0; i < n; i++)
    writeFileSync(join(dir, "leases", `${i}.pid`), `${process.pid} ${Date.now() + 3600_000} widget`);
};

describe("fleet lane + dispatch + reap", () => {
  test("shadow records decisions and starts nothing; fleet queues one item per job", async () => {
    const dir = host(
      {
        acme: [
          ["bugfix", "bugfix", "*/5 * * * *"],
          ["retry", "retry", "7,37 * * * *"],
          ["blog", "blog", "0 9 * * *"],
        ],
        widget: [["support", "support", "*/10 * * * *"]],
      },
      { acme: { care: { mode: "fleet" } }, widget: { care: { mode: "shadow" } } },
    );
    const now = { t: T("2026-12-15T10:12:30Z") };
    const { deps, checks } = fakeDeps(now);
    const r1 = await runLane(dir, "care", deps);
    expect(r1.enqueued).toEqual(["acme|bugfix|2026-12-15T10:10", "widget|support|2026-12-15T10:10"]);
    // nothing due for the retry entry (no marker): the queue replaces its cron
    now.t = T("2026-12-15T10:22:30Z");
    const r2 = await runLane(dir, "care", deps);
    // the 10:15 and 10:20 slots of acme collapse into the still queued item
    expect(r2.enqueued).toEqual(["widget|support|2026-12-15T10:20"]);
    expect(r2.skipped).toContain("acme|bugfix|2026-12-15T10:20 skip:already-queued");
    const db = openQueue(dir);
    expect(db.query("select key from items").all()).toEqual([{ key: "acme|bugfix|2026-12-15T10:10" }]);
    expect((db.query("select count(*) as n from shadow").get() as { n: number }).n).toBe(2);
    db.close();
    expect(checks.map((c) => c.slug)).toEqual(["kit-lane-care", "kit-lane-care"]);
    // growth lane of acme is legacy: nothing
    expect((await runLane(dir, "growth", deps)).enqueued).toEqual([]);
  });

  test("a due retry marker queues the retry entry of a fleet product", async () => {
    const dir = host({ acme: [["retry", "retry", "7,37 * * * *"]] }, { acme: { care: { mode: "fleet" } } });
    const now = { t: T("2026-12-15T10:12:30Z") };
    mkdirSync(join(dir, "retry"), { recursive: true });
    writeFileSync(join(dir, "retry", "acme.bugfix.json"), JSON.stringify({ next_at: now.t - 1000 }));
    const { deps } = fakeDeps(now);
    expect((await runLane(dir, "care", deps)).enqueued).toEqual(["acme|retry|2026-12-15T10:12"]);
  });

  test("dispatch: priority, reserved leases, one writer per product, claim-time ownership", async () => {
    const dir = host(
      {
        acme: [
          ["bugfix-urgent", "bugfix", "*/5 * * * *"],
          ["feature", "feature", "*/5 * * * *"],
          ["blog", "blog", "*/5 * * * *"],
          ["digest", "digest", "*/5 * * * *"],
        ],
        widget: [["bugfix", "bugfix", "*/5 * * * *"]],
      },
      {
        acme: { care: { mode: "fleet" }, growth: { mode: "fleet" }, digest: { mode: "fleet" } },
        widget: { care: { mode: "fleet" } },
      },
    );
    const now = { t: T("2026-12-15T10:06:00Z") };
    const f = fakeDeps(now);
    for (const l of ["care", "growth", "digest"] as const) await runLane(dir, l, f.deps);
    leases(dir, 4); // 2 free: only priority <= 2 work and light entries may start
    const r = await dispatch(dir, f.deps);
    expect(f.started.sort()).toEqual(["acme-bugfix-urgent", "acme-digest"]);
    expect(r.held.some((h) => h.startsWith("widget|bugfix") && h.includes("leases"))).toBe(true);
    // free leases again, but acme's feature and blog are writers: only one of them at a time
    leases(dir, 0);
    rmSync(join(dir, "leases"), { recursive: true });
    now.t += 60_000;
    // a running urgent fix is a writer too: acme's feature waits for it
    const g = fakeDeps(now, ["kit-ap-acme-bugfix-urgent"]);
    const rg = await dispatch(dir, g.deps);
    expect(g.started.sort()).toEqual(["widget-bugfix"]);
    expect(rg.held.some((x) => x.startsWith("acme|feature") && x.includes("product busy"))).toBe(true);
    const g2 = fakeDeps(now, ["kit-ap-widget-bugfix"]);
    await dispatch(dir, g2.deps);
    expect(g2.started).toEqual(["acme-feature"]);
    // ownership flipped back to legacy: the queued blog item is dropped at claim time
    writeFileSync(join(dir, "fleet", "owners.json"), JSON.stringify({ acme: { growth: { mode: "legacy" } } }));
    now.t += 60_000;
    const h = fakeDeps(now);
    const r3 = await dispatch(dir, h.deps);
    expect(r3.dropped.some((d) => d.startsWith("acme|blog") && d.includes("no longer fleet-owned"))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "fleet", "status.json"), "utf8")).version).toBe(1);
  });

  test("pause flag holds, expired items are dropped, reap settles ended units and checks freshness", async () => {
    const dir = host({ acme: [["support", "support", "*/10 * * * *"]] }, { acme: { care: { mode: "fleet" } } });
    const now = { t: T("2026-12-15T10:01:00Z") };
    const f = fakeDeps(now);
    await runLane(dir, "care", f.deps);
    mkdirSync(join(dir, "fleet", "paused"), { recursive: true });
    writeFileSync(join(dir, "fleet", "paused", "acme.care"), "");
    expect((await dispatch(dir, f.deps)).held[0]).toContain("paused (fleet/paused/acme.care)");
    rmFile(join(dir, "fleet", "paused", "acme.care"));
    await dispatch(dir, f.deps);
    expect(f.started).toEqual(["acme-support"]);
    now.t += 10 * 60_000;
    await runLane(dir, "care", f.deps);
    const r = await reap(dir, f.deps);
    expect(r.ended).toEqual(["acme|support|2026-12-15T10:00 ended"]);
    expect(r.fresh.acme).toBe("ok");
    expect(f.checks.some((c) => c.slug === "kit-fresh-acme" && c.ok)).toBe(true);
    // a queued item past its TTL expires
    now.t += 7 * 3600_000;
    const r2 = await reap(dir, f.deps);
    expect(r2.expired).toEqual(["acme|support|2026-12-15T10:10"]);
    expect(r2.fresh.acme).toContain("last evaluated");
  });
});

function rmFile(f: string) {
  rmSync(f, { force: true });
}

describe("fleet review fixes", () => {
  test("an unreadable owners file holds the queue instead of dropping it", async () => {
    const dir = host({ acme: [["bugfix", "bugfix", "*/5 * * * *"]] }, { acme: { care: { mode: "fleet" } } });
    const now = { t: T("2026-12-15T10:06:00Z") };
    const f = fakeDeps(now);
    await runLane(dir, "care", f.deps);
    writeFileSync(join(dir, "fleet", "owners.json"), "{ half-written");
    const r = await dispatch(dir, f.deps);
    expect(r.errors[0]).toContain("holding the queue");
    expect(f.started).toEqual([]);
    const db = openQueue(dir);
    expect((db.query("select state from items").get() as { state: string }).state).toBe("queued");
    db.close();
  });

  test("a failed shim start is retried, a slot the job already ran is not queued again", async () => {
    const dir = host({ acme: [["bugfix", "bugfix", "*/5 * * * *"]] }, { acme: { care: { mode: "fleet" } } });
    const now = { t: T("2026-12-15T10:06:00Z") };
    const f = fakeDeps(now);
    f.deps.start = () => ({ code: 1, out: "boom" });
    await runLane(dir, "care", f.deps);
    expect((await dispatch(dir, f.deps)).errors[0]).toContain("retried in 5 min");
    const db = openQueue(dir);
    expect(db.query("select state, attempt from items").get()).toEqual({ state: "queued", attempt: 1 });
    db.close();
    // the runner started the job at 10:10:20 (its own scheduler job, before the cut-over): no second 10:10 run
    mkdirSync(join(dir, "last"), { recursive: true });
    writeFileSync(join(dir, "last", "acme.bugfix.json"), "{}");
    const { utimesSync } = await import("node:fs");
    utimesSync(
      join(dir, "last", "acme.bugfix.json"),
      new Date(T("2026-12-15T10:10:20Z")),
      new Date(T("2026-12-15T10:10:20Z")),
    );
    now.t = T("2026-12-15T10:11:00Z");
    const db2 = openQueue(dir);
    db2.query("delete from items").run();
    db2.close();
    const r = await runLane(dir, "care", f.deps);
    expect(r.skipped).toContain("acme|bugfix|2026-12-15T10:10 skip:already-ran");
  });

  test("a legacy lane keeps its window moving: a later move to fleet replays nothing", async () => {
    const dir = host({ acme: [["bugfix", "bugfix", "*/5 * * * *"]] }, { acme: { care: { mode: "legacy" } } });
    const now = { t: T("2026-12-15T08:00:30Z") };
    const f = fakeDeps(now);
    await runLane(dir, "care", f.deps);
    now.t = T("2026-12-15T10:01:30Z");
    await runLane(dir, "care", f.deps);
    writeFileSync(join(dir, "fleet", "owners.json"), JSON.stringify({ acme: { care: { mode: "fleet" } } }));
    now.t = T("2026-12-15T10:06:30Z");
    expect((await runLane(dir, "care", f.deps)).enqueued).toEqual(["acme|bugfix|2026-12-15T10:05"]);
  });

  test("a host with 2 leases still admits bugfix work (one kept for urgent)", async () => {
    const dir = host({ widget: [["bugfix", "bugfix", "*/5 * * * *"]] }, { widget: { care: { mode: "fleet" } } });
    const now = { t: T("2026-12-15T10:06:00Z") };
    const f = fakeDeps(now, [], { KIT_MAX_AGENT_RUNS: "2" });
    await runLane(dir, "care", f.deps);
    await dispatch(dir, f.deps);
    expect(f.started).toEqual(["widget-bugfix"]);
  });
});

describe("fleet CLI", () => {
  test("fleet manifest --repo answers (the CLI must not import its own entry module and hang)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-fleet-cli-"));
    const repo = join(dir, "acme");
    mkdirSync(repo);
    writeFileSync(
      join(repo, "kit.config.json"),
      JSON.stringify({
        autopilot: {
          product: "acme",
          jobs: [
            { id: "bugfix-urgent", kind: "bugfix", schedule: "every 30m" },
            { id: "blog", kind: "blog", schedule: "weekly mon 09:00", lane: "custom" },
          ],
        },
      }),
    );
    const cfg = join(dir, "fleet-host.json");
    writeFileSync(cfg, JSON.stringify({ stateDir: dir, scriptsDir: dir, products: { acme: { repo } } }));
    const proc = Bun.spawn(
      [
        "bun",
        join(import.meta.dir, "src", "main.ts"),
        "fleet",
        "manifest",
        "--repo",
        repo,
        "--product",
        "acme",
        "--fleet-config",
        cfg,
        "--json",
      ],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, KIT_FLEET_EVENTS: "off" } },
    );
    const timer = setTimeout(() => proc.kill(), 30_000);
    const out = await new Response(proc.stdout).text();
    clearTimeout(timer);
    expect(await proc.exited).toBe(0);
    const d = JSON.parse(out) as { data: { entries: { job: string; lane: string; priority: number }[] } };
    expect(
      d.data.entries.filter((e) => e.job !== "retry" && e.job !== "digest").map((e) => [e.job, e.lane, e.priority]),
    ).toEqual([
      ["bugfix-urgent", "care", 0],
      ["blog", "custom", 6],
    ]);
  }, 40_000);
});

describe("fleet breakers", () => {
  test("3 job failures open it, infra failures never count, release opens on the first deploy_failed", () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-fleet-b-"));
    const f = join(dir, "ledger.db");
    const db = new Database(f);
    db.exec("create table runs (run_id text, product text, job text, status text, outcome text, started_at integer)");
    const now = T("2026-12-15T10:00:00Z");
    const add = (job: string, status: string, outcome: string, minAgo: number) =>
      db
        .query("insert into runs values (?, 'acme', ?, ?, ?, ?)")
        .run(`${job}${minAgo}`, job, status, outcome, now - minAgo * 60_000);
    for (const m of [10, 20, 30]) add("bugfix", "failed", "gate_failed", m);
    add("support", "failed", "agent_error", 10);
    add("support", "skipped", "busy", 15);
    add("support", "failed", "agent_error", 20);
    add("support", "failed", "killed", 30);
    add("release", "failed", "deploy_failed", 5);
    db.close();
    const m: Manifest = {
      version: 1,
      generatedAt: "",
      products: {
        acme: {
          repo: dir,
          entries: ["bugfix", "support", "release"].map((j) => makeEntry("acme", `acme-${j}`, "* * * * *", "x", {})),
        },
      },
    };
    const b = computeBreakers(f, m, {}, now);
    expect(Object.keys(b).sort()).toEqual(["acme|bugfix|gate_failed", "acme|release|deploy_failed"]);
    expect(b["acme|release|deploy_failed"]?.until).toBe(now - 5 * 60_000 + 2 * 3600_000);
  });
});

describe("transient and recurring signals", () => {
  test("gateway shutdown is an interruption, other kills are not", () => {
    expect(interruptedByHost(130, "")).toBe(true);
    expect(interruptedByHost(1, "Gateway shutting down: this turn was interrupted")).toBe(true);
    expect(interruptedByHost(137, "")).toBe(false);
    expect(interruptedByHost(0, "Gateway shutting down")).toBe(false);
  });

  test("a claimed issue counts again when errors recur after the claim or the claim went stale", async () => {
    const now = T("2026-12-15T12:00:00Z");
    const rows = [
      [1, "recurs after the grace", "claimed", 1, now - 60_000, now - 3 * 3600_000],
      [2, "errors before a fresh claim", "investigating", 1, now - 7200_000, now - 3600_000],
      [3, "stale claim", "investigating", 2, now - 9 * 3600_000, now - STALE_CLAIM_MS - 60_000],
      [4, "recurs but the fix is being made", "claimed", 1, now - 60_000, now - 30 * 60_000],
      [5, "no claim row", "claimed", 1, now - 60_000, null],
    ];
    const fetcher = (async () => new Response(JSON.stringify({ rows }))) as unknown as typeof fetch;
    const got = await recurringClaimed({ url: "http://watch.test", project: "acme", token: "t" }, 0, { fetcher, now });
    expect(got.map((i) => i.id)).toEqual(["ACME-1", "ACME-3"]);
  });
});

describe("cut-over gaps (contract v4)", () => {
  test("a job moved to care keeps its care rank: urgent stays 0, an unknown custom kind ranks as feature", () => {
    const kinds = { "bugfix-urgent": "custom", bugfix: "custom", feature: "custom", triage: "custom" };
    const lanes = { "bugfix-urgent": "care", bugfix: "care", feature: "care", triage: "care" };
    const got = ["bugfix-urgent", "bugfix", "feature", "triage"].map((j) => {
      const e = makeEntry("acme", `acme-${j}`, "*/30 * * * *", "x", kinds, { lanes });
      return [j, e.kind, e.lane, e.priority];
    });
    expect(got).toEqual([
      ["bugfix-urgent", "bugfix-urgent", "care", 0],
      ["bugfix", "bugfix", "care", 3],
      ["feature", "feature", "care", 5],
      ["triage", "triage", "care", 5],
    ]);
    // the same custom kind outside care keeps custom's rank
    expect(makeEntry("acme", "acme-triage", "* * * * *", "x", kinds).priority).toBe(7);
    expect(priorityOf("support", "care")).toBe(2);
  });

  test("platform lane: retry runs only on a due marker once the platform is fleet-owned", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-fleet-p-"));
    const m: Manifest = {
      version: 1,
      generatedAt: "",
      products: {
        plat: {
          repo: dir,
          platform: true,
          entries: ["retry", "service-care"].map((j) =>
            makeEntry("plat", `plat-${j}`, "20,50 * * * *", join(dir, `kit-ap-plat-${j}.sh`), {}, { platform: true }),
          ),
        },
      },
    };
    expect(m.products.plat?.entries.map((e) => e.lane)).toEqual(["platform", "platform"]);
    writeManifest(dir, m);
    writeFileSync(join(dir, "fleet", "owners.json"), JSON.stringify({ plat: { platform: { mode: "fleet" } } }));
    const now = { t: T("2026-12-15T10:21:00Z") };
    const f = fakeDeps(now);
    expect((await runLane(dir, "platform", f.deps)).enqueued).toEqual(["plat|service-care|2026-12-15T10:20"]);
    mkdirSync(join(dir, "retry"), { recursive: true });
    writeFileSync(join(dir, "retry", "plat.service-care.json"), JSON.stringify({ next_at: now.t }));
    now.t = T("2026-12-15T10:31:00Z");
    expect((await runLane(dir, "platform", f.deps)).enqueued).toEqual(["plat|retry|2026-12-15T10:31"]);
  });

  test("an on-demand entry (no schedule) is skipped without an error", async () => {
    const dir = host({ acme: [["support", "support", "*/10 * * * *"]] }, { acme: { care: { mode: "shadow" } } });
    const m = JSON.parse(readFileSync(join(dir, "fleet", "manifest.json"), "utf8")) as Manifest;
    m.products.acme?.entries.push(
      makeEntry("acme", "acme-review-fix", "", "x", {}, { lanes: { "review-fix": "care" } }),
    );
    writeManifest(dir, m);
    const r = await runLane(dir, "care", fakeDeps({ t: T("2026-12-15T10:01:00Z") }).deps);
    expect(r.errors).toEqual([]);
    expect(r.enqueued).toEqual(["acme|support|2026-12-15T10:00"]);
  });

  test("runs started outside the dispatcher hold a lease and the product's writer slot", async () => {
    const dir = host(
      {
        acme: [["feature", "feature", "*/5 * * * *"]],
        widget: [["feature", "feature", "*/5 * * * *"]],
        gizmo: [["bugfix", "bugfix", "*/5 * * * *"]],
      },
      {
        acme: { care: { mode: "fleet" } },
        widget: { care: { mode: "fleet" } },
        gizmo: { care: { mode: "fleet" } },
      },
    );
    const now = { t: T("2026-12-15T10:06:00Z") };
    const f = fakeDeps(now, ["kit-ap-widget-review-fix"], { KIT_MAX_AGENT_RUNS: "6" });
    await runLane(dir, "care", f.deps);
    // acme: the urgent listener started a run (detached process, no unit, no lease yet)
    mkdirSync(join(dir, "trigger", "started"), { recursive: true });
    writeFileSync(join(dir, "trigger", "started", "acme.pid"), String(process.pid));
    const r = await dispatch(dir, f.deps, { dryRun: true });
    expect(r.held.some((x) => x.startsWith("acme|feature") && x.includes("product busy"))).toBe(true);
    // widget: an on-demand unit the manifest does not know counts as a writer
    expect(r.held.some((x) => x.startsWith("widget|feature") && x.includes("product busy"))).toBe(true);
    expect(r.started).toEqual(["gizmo|bugfix|2026-12-15T10:05 (dry run)"]);
    // both outside runs hold a lease: of 4, 2 are kept for urgent/support, so gizmo's bugfix waits
    const small = fakeDeps(now, ["kit-ap-widget-review-fix"], { KIT_MAX_AGENT_RUNS: "4" });
    const r1 = await dispatch(dir, small.deps);
    expect(r1.held.some((x) => x.startsWith("gizmo|bugfix") && x.includes("leases 2/4"))).toBe(true);
    expect(small.started).toEqual([]);
    // a live job lock (a person ran the job) holds the product too
    rmSync(join(dir, "trigger"), { recursive: true });
    mkdirSync(join(dir, "locks"), { recursive: true });
    writeFileSync(join(dir, "locks", "acme.release.pid"), `${process.pid} ${now.t}`);
    const g = fakeDeps(now, [], { KIT_MAX_AGENT_RUNS: "6" });
    const r2 = await dispatch(dir, g.deps);
    expect(r2.held.some((x) => x.startsWith("acme|feature") && x.includes("product busy"))).toBe(true);
    expect(g.started.sort()).toEqual(["gizmo-bugfix", "widget-feature"]);
  });

  test("autopilot.fleet event: scheduler counts, projects, old jobs paused until; sent on change or every 15 min", async () => {
    const dir = host(
      { acme: [["support", "support", "*/10 * * * *"]], plat: [["service-care", "custom", "0 * * * *"]] },
      {
        acme: {
          care: {
            mode: "fleet",
            since: "2026-12-15T09:00:00Z",
            oldPausedAt: "2026-12-15T09:00:00Z",
            deleteAfter: "2026-12-22T09:00:00Z",
          },
        },
      },
    );
    const m = JSON.parse(readFileSync(join(dir, "fleet", "manifest.json"), "utf8")) as Manifest;
    if (m.products.plat) m.products.plat.platform = true;
    writeManifest(dir, m);
    const jobsFile = join(dir, "jobs.json");
    writeFileSync(
      jobsFile,
      JSON.stringify({
        jobs: [
          { name: "kit-lane-care", enabled: true, state: "scheduled" },
          { name: "kit-dispatch", enabled: true, state: "scheduled" },
          { name: "kit-ap-acme-support", enabled: true, state: "paused" },
          { name: "kit-ap-plat-service-care", enabled: true, state: "scheduled" },
          { name: "kit-ap-acme-old", enabled: false, state: "completed" },
          { name: "other", enabled: true, state: "scheduled" },
        ],
      }),
    );
    expect(schedulerCounts(jobsFile)).toEqual({ lanes: 2, legacy: 1, legacyPaused: 1 });
    const now = { t: T("2026-12-15T10:01:00Z") };
    const sent: Record<string, unknown>[] = [];
    const f = fakeDeps(now);
    f.deps.host = { jobsFile, projects: { acme: "acme", plat: "company" } };
    f.deps.event = async (props) => {
      sent.push(props);
      return true;
    };
    await dispatch(dir, f.deps);
    await reap(dir, f.deps);
    const n = sent.length;
    expect(n).toBeGreaterThanOrEqual(1);
    const st = sent[n - 1] as {
      scheduler: unknown;
      products: Record<string, { project: string; platform?: boolean; lanes: Record<string, unknown> }>;
    };
    expect(st.scheduler).toEqual({ lanes: 2, legacy: 1, legacyPaused: 1 });
    expect(st.products.plat?.project).toBe("company");
    expect(st.products.plat?.platform).toBe(true);
    expect(st.products.acme?.lanes.care).toMatchObject({ mode: "fleet", oldPausedUntil: "2026-12-22T09:00:00Z" });
    // same status a minute later: nothing; 15 min later: sent again; a change: sent at once
    now.t += 60_000;
    await dispatch(dir, f.deps);
    await reap(dir, f.deps);
    expect(sent.length).toBe(n);
    now.t += 15 * 60_000;
    await reap(dir, f.deps);
    expect(sent.length).toBe(n + 1);
    now.t += 60_000;
    writeFileSync(jobsFile, JSON.stringify({ jobs: [{ name: "kit-lane-care", enabled: true, state: "scheduled" }] }));
    await reap(dir, f.deps);
    expect(sent.length).toBe(n + 2);
    // a failed send is retried on the next tick (the last-sent marker only moves when Watch took it)
    f.deps.event = async () => false;
    writeFileSync(jobsFile, JSON.stringify({ jobs: [] }));
    const status = JSON.parse(readFileSync(join(dir, "fleet", "status.json"), "utf8"));
    expect(await emitFleetEvent(dir, { ...status, scheduler: null }, f.deps)).toBe(false);
    // the sent item is a production server event that is never a user (Watch keeps it out of dev and of user counts)
    const item = fleetEventItem({ a: 1 }, "h", "2026-12-15T10:00:00Z");
    expect(item).toMatchObject({ name: "autopilot.fleet", distinct_id: "fleet", environment: "production" });
    expect(item.props).toMatchObject({ a: 1, hash: "h", $lib: "collector/kit-fleet", is_internal: true });
  });

  test("shadow diff: only clean ticks count, a changed kit.config refuses its product until reinstall", () => {
    const dir = host({ acme: [["growth", "growth", "0 4 * * 1"]] }, { acme: { growth: { mode: "shadow" } } });
    const repo = join(dir, "acme");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "kit.config.ts"), "export default {}\n");
    const m = JSON.parse(readFileSync(join(dir, "fleet", "manifest.json"), "utf8")) as Manifest;
    if (m.products.acme) m.products.acme.configHash = "mtime:1";
    writeManifest(dir, m);
    const db = openQueue(dir);
    const now = T("2026-12-15T10:00:00Z");
    db.query("insert into ticks (name, at, ms, ok, note) values ('kit-lane-growth', ?, 5, 1, '')").run(now - 3600_000);
    db.query("insert into ticks (name, at, ms, ok, note) values ('kit-lane-growth', ?, 5, 0, 'x')").run(now - 1800_000);
    db.close();
    const jobsFile = join(dir, "jobs.json");
    writeFileSync(
      jobsFile,
      JSON.stringify({ jobs: [{ id: "j1", name: "kit-ap-acme-growth", next_run_at: "2026-12-21T04:00:00Z" }] }),
    );
    const d = shadowDiff(dir, jobsFile, join(dir, "none.db"), now - 2 * 3600_000, now);
    expect(d.ticks["kit-lane-growth"]).toBe(1);
    expect(d.manifests.acme).toBe("stale_manifest");
    expect(d.rows.find((r) => r.job === "(manifest)")).toMatchObject({ lane: "growth", nextSame: false });
    // the weekly step never fired in shadow: its next slot equal to the scheduler's is its proof
    expect(d.rows.find((r) => r.job === "growth")).toMatchObject({ legacy: 0, shadow: 0, nextSame: true });
    expect(d.clean.acme).toBe(false);
  });
});
