import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSettings } from "./src/config.ts";
import { shadowDiff } from "./src/fleet/cli.ts";
import { firings, nextFiring, parseCron } from "./src/fleet/cron.ts";
import {
  activeUnits,
  agedRank,
  type CheckIn,
  computeBreakers,
  type Deps,
  dispatch,
  emitFleetEvent,
  fleetEventItem,
  leasesNeeded,
  reap,
  runLane,
  schedulerCounts,
} from "./src/fleet/engine.ts";
import { entryKind, laneOf, makeEntry, priorityOf } from "./src/fleet/lanes.ts";
import { fleetHold, type Item, type Manifest, type Owners, openQueue, writeManifest } from "./src/fleet/state.ts";
import { interruptedByHost, retryBusy } from "./src/pipeline.ts";
import { recurringClaimed, STALE_CLAIM_MS } from "./src/signal.ts";
import type { Settings } from "./src/types.ts";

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
    leaseUnit: () => null,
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

  test("a host hold keeps the window (the daily slot runs after it); a dead guard's hold is lifted", async () => {
    const dir = host({ acme: [["blog", "blog", "0 9 * * *"]] }, { acme: { growth: { mode: "fleet" } } });
    const now = { t: T("2026-12-15T08:50:00Z") };
    const f = fakeDeps(now);
    await runLane(dir, "growth", f.deps);
    // gateway guard waiting (live pid) across the 09:00 slot: nothing evaluated, nothing lost
    writeFileSync(join(dir, "PAUSED"), `gateway-guard ${process.pid}\n`);
    now.t = T("2026-12-15T09:00:30Z");
    const held = await runLane(dir, "growth", f.deps);
    expect(held.enqueued).toEqual([]);
    expect(held.skipped[0]).toContain("held: host PAUSED");
    expect((await reap(dir, f.deps)).fresh.acme).toBe("ok");
    rmSync(join(dir, "PAUSED"));
    now.t = T("2026-12-15T09:30:30Z");
    expect((await runLane(dir, "growth", f.deps)).enqueued).toEqual(["acme|blog|2026-12-15T09:00"]);
    // a guard killed mid-wait leaves its mark: a dead pid is no hold, and the mark is removed
    writeFileSync(join(dir, "PAUSED"), "gateway-guard 999999999\n");
    now.t = T("2026-12-16T09:00:30Z");
    expect((await runLane(dir, "growth", f.deps)).skipped.some((s) => s.startsWith("held"))).toBe(false);
    expect(existsSync(join(dir, "PAUSED"))).toBe(false);
  });

  test("an unanswered unit list settles nothing and starts nothing", async () => {
    const dir = host({ acme: [["bugfix", "bugfix", "*/5 * * * *"]] }, { acme: { care: { mode: "fleet" } } });
    const now = { t: T("2026-12-15T10:06:00Z") };
    const f = fakeDeps(now);
    await runLane(dir, "care", f.deps);
    await dispatch(dir, f.deps);
    expect(f.started).toEqual(["acme-bugfix"]);
    const broken = fakeDeps(now);
    broken.deps.units = () => {
      throw new Error("systemctl list-units failed: exit 1");
    };
    now.t += 10 * 60_000;
    await reap(dir, broken.deps);
    const db = openQueue(dir);
    expect(db.query("select state from items").all()).toEqual([{ state: "running" }]);
    db.close();
    expect((await dispatch(dir, broken.deps)).errors.join(" ")).toContain("list-units failed");
    expect(broken.started).toEqual([]);
  });

  test("a due retry marker queues the retry entry of a fleet product", async () => {
    const dir = host({ acme: [["retry", "retry", "7,37 * * * *"]] }, { acme: { care: { mode: "fleet" } } });
    const now = { t: T("2026-12-15T10:12:30Z") };
    mkdirSync(join(dir, "retry"), { recursive: true });
    writeFileSync(join(dir, "retry", "acme.bugfix.json"), JSON.stringify({ next_at: now.t - 1000 }));
    const { deps } = fakeDeps(now);
    expect((await runLane(dir, "care", deps)).enqueued).toEqual(["acme|retry|2026-12-15T10:12"]);
  });

  test("a retry woken for a support run ranks like support and starts while only the reserved leases are free", async () => {
    const dir = host(
      {
        acme: [
          ["retry", "retry", "7,37 * * * *"],
          ["support", "support", "24 3,15 * * *"],
        ],
      },
      { acme: { care: { mode: "fleet" } } },
    );
    const now = { t: T("2026-12-15T10:12:30Z") };
    mkdirSync(join(dir, "retry"), { recursive: true });
    writeFileSync(join(dir, "retry", "acme.support.json"), JSON.stringify({ next_at: now.t - 1000 }));
    const f = fakeDeps(now);
    expect((await runLane(dir, "care", f.deps)).enqueued).toEqual(["acme|retry|2026-12-15T10:12"]);
    const db = openQueue(dir);
    expect(db.query<{ priority: number }, []>("select priority from items where job = 'retry'").get()?.priority).toBe(
      priorityOf("support", "care"),
    );
    db.close();
    leases(dir, 4); // 2 free = the reserved ones: a rank-4 retry would wait here until its TTL
    const r = await dispatch(dir, f.deps);
    expect(r.started).toEqual(["acme|retry|2026-12-15T10:12"]);
    expect(f.started).toEqual(["acme-retry"]);
  });

  test("a retry for a low-rank job keeps the retry entry's own rank", async () => {
    const dir = host(
      {
        acme: [
          ["retry", "retry", "7,37 * * * *"],
          ["feature", "feature", "0 3 * * *"],
        ],
      },
      { acme: { care: { mode: "fleet" } } },
    );
    const now = { t: T("2026-12-15T10:12:30Z") };
    mkdirSync(join(dir, "retry"), { recursive: true });
    writeFileSync(join(dir, "retry", "acme.feature.json"), JSON.stringify({ next_at: now.t - 1000 }));
    const f = fakeDeps(now);
    await runLane(dir, "care", f.deps);
    const db = openQueue(dir);
    expect(db.query<{ priority: number }, []>("select priority from items where job = 'retry'").get()?.priority).toBe(
      priorityOf("retry", "care"),
    );
    db.close();
    leases(dir, 4);
    expect((await dispatch(dir, f.deps)).started).toEqual([]);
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

  test("a recent start whose unit already ended holds no lease (quick precheck skips do not starve the queue)", async () => {
    const products: Record<string, [string, string, string][]> = {};
    const owners: Owners = {};
    for (const p of ["a1", "a2", "a3", "a4", "b1", "b2"]) {
      products[p] = [
        [
          p.startsWith("a") ? "bugfix-urgent" : "ops-followup",
          p.startsWith("a") ? "bugfix" : "ops-followup",
          "*/5 * * * *",
        ],
      ];
      owners[p] = { care: { mode: "fleet" } };
    }
    const dir = host(products, owners);
    const now = { t: T("2026-12-15T10:06:00Z") };
    const f = fakeDeps(now);
    await runLane(dir, "care", f.deps);
    await dispatch(dir, f.deps, { maxStarts: 4 });
    expect(f.started.sort()).toEqual(["a1-bugfix-urgent", "a2-bugfix-urgent", "a3-bugfix-urgent", "a4-bugfix-urgent"]);
    now.t += 60_000;
    // all four ended within the minute: the ops-followups start at once
    const g = fakeDeps(now, []);
    await dispatch(dir, g.deps);
    expect(g.started.sort()).toEqual(["b1-ops-followup", "b2-ops-followup"]);
    // the same burst still running holds 4 of 6 leases: non-urgent work waits (2 kept for urgent/support)
    const dir2 = host(products, owners);
    const n2 = { t: T("2026-12-15T10:06:00Z") };
    const f2 = fakeDeps(n2);
    await runLane(dir2, "care", f2.deps);
    await dispatch(dir2, f2.deps, { maxStarts: 4 });
    n2.t += 60_000;
    const g2 = fakeDeps(n2, [
      "kit-ap-a1-bugfix-urgent",
      "kit-ap-a2-bugfix-urgent",
      "kit-ap-a3-bugfix-urgent",
      "kit-ap-a4-bugfix-urgent",
    ]);
    const r2 = await dispatch(dir2, g2.deps);
    expect(g2.started).toEqual([]);
    expect(r2.held.some((x) => x.startsWith("b1|ops-followup") && x.includes("leases 4/6"))).toBe(true);
  });

  test("a host with 2 leases still admits bugfix work (one kept for urgent)", async () => {
    const dir = host({ widget: [["bugfix", "bugfix", "*/5 * * * *"]] }, { widget: { care: { mode: "fleet" } } });
    const now = { t: T("2026-12-15T10:06:00Z") };
    const f = fakeDeps(now, [], { KIT_MAX_AGENT_RUNS: "2" });
    await runLane(dir, "care", f.deps);
    await dispatch(dir, f.deps);
    expect(f.started).toEqual(["widget-bugfix"]);
  });

  test("a waiting follow-up ages within its TTL and starts on 2 free leases instead of expiring (lease starvation)", async () => {
    const dir = host(
      { acme: [["ops-followup", "ops-followup", "5,20,35,50 * * * *"]] },
      { acme: { care: { mode: "fleet" } } },
    );
    const now = { t: T("2026-12-15T10:05:30Z") };
    const f = fakeDeps(now);
    await runLane(dir, "care", f.deps);
    const db = openQueue(dir);
    const it = db.query<Item, []>("select * from items").get() as Item;
    db.close();
    // a care item of a 15 min job lives 30 min: aging steps of 10 min, two steps before it would expire
    expect(it.expires_at - it.slot).toBe(30 * 60_000);
    expect(agedRank(it, now.t)).toBe(4);
    expect(agedRank(it, now.t + 10 * 60_000)).toBe(3);
    expect(agedRank(it, now.t + 20 * 60_000)).toBe(2);
    expect(agedRank(it, now.t + 24 * 3600_000)).toBe(1); // never past 1: an urgent fix (0) still goes first
    expect(leasesNeeded(it, now.t, 2)).toBe(3);
    expect(leasesNeeded(it, now.t + 20 * 60_000, 2)).toBe(2);
    // 4 of 6 leases taken the whole time (as measured 2026-12-21): fresh, the follow-up keeps the reserved 2 free
    leases(dir, 4);
    const r1 = await dispatch(dir, f.deps);
    expect(f.started).toEqual([]);
    expect(r1.held[0]).toContain("leases 4/6 (rank 4, needs 3 free)");
    // 20 min later it ranks like support work: starts on 2 free leases (one left for urgent), long before its TTL
    now.t += 20 * 60_000;
    const r2 = await dispatch(dir, f.deps);
    expect(r2.started).toEqual(["acme|ops-followup|2026-12-15T10:05"]);
    expect(r2.dropped).toEqual([]);
  });

  test("an aged item never takes the last free lease and never jumps an urgent fix", async () => {
    const dir = host(
      {
        acme: [["ops-followup", "ops-followup", "5,20,35,50 * * * *"]],
        widget: [["bugfix-urgent", "bugfix", "*/30 * * * *"]],
      },
      { acme: { care: { mode: "fleet" } }, widget: { care: { mode: "fleet" } } },
    );
    const now = { t: T("2026-12-15T10:05:30Z") };
    const f = fakeDeps(now);
    await runLane(dir, "care", f.deps);
    // 5 of 6 taken at 10:30: the aged follow-up (rank 2, needs 2) waits, the urgent fix takes the last lease
    now.t = T("2026-12-15T10:30:30Z");
    await runLane(dir, "care", f.deps);
    leases(dir, 5);
    const r = await dispatch(dir, f.deps);
    expect(f.started).toEqual(["widget-bugfix-urgent"]);
    expect(r.held.some((h) => h.startsWith("acme|ops-followup") && h.includes("rank 2, needs 2 free"))).toBe(true);
  });

  test("a recent start whose runner already took its lease counts once, not twice", async () => {
    const dir = host(
      {
        acme: [["bugfix", "bugfix", "*/5 * * * *"]],
        widget: [["ops-followup", "ops-followup", "7 * * * *"]],
      },
      { acme: { care: { mode: "fleet" } }, widget: { care: { mode: "fleet" } } },
    );
    const now = { t: T("2026-12-15T10:06:00Z") };
    const f = fakeDeps(now);
    await runLane(dir, "care", f.deps);
    await dispatch(dir, f.deps);
    expect(f.started).toEqual(["acme-bugfix"]);
    // a minute later acme's runner holds its lease (one of 3 live ones); widget's follow-up is fresh (needs 3 free)
    now.t = T("2026-12-15T10:07:30Z");
    await runLane(dir, "care", f.deps);
    leases(dir, 3);
    const twice = fakeDeps(now, ["kit-ap-acme-bugfix"]);
    twice.deps.leaseUnit = () => null; // no unit known for the lease: the start counts on top (3 + 1)
    expect((await dispatch(dir, twice.deps, { dryRun: true })).held[0]).toContain("leases 4/6");
    const once = fakeDeps(now, ["kit-ap-acme-bugfix"]);
    once.deps.leaseUnit = () => "kit-ap-acme-bugfix"; // the lease holder runs in acme's unit: counted once
    expect((await dispatch(dir, once.deps)).started).toEqual(["widget|ops-followup|2026-12-15T10:07"]);
  });
});

describe("dispatch passes within one tick", () => {
  const care = (names: string[], kind = "ops-followup") =>
    host(
      Object.fromEntries(names.map((p) => [p, [[kind, kind, "*/5 * * * *"]] as [string, string, string][]])),
      Object.fromEntries(names.map((p) => [p, { care: { mode: "fleet" as const } }])),
    );
  /** Units that end `runMs` after their start; `sleep` moves the clock. */
  function simDeps(now: { t: number }, runMs: (id: string) => number) {
    const f = fakeDeps(now);
    const live = new Map<string, number>();
    let most = 0;
    const units = () => [...live].filter(([, until]) => until > now.t).map(([u]) => u);
    f.deps.units = units;
    f.deps.start = (shim) => {
      const id = shim.replace(/.*kit-ap-/, "").replace(/\.sh$/, "");
      f.started.push(id);
      live.set(`kit-ap-${id}`, now.t + runMs(id));
      most = Math.max(most, units().length);
      return { code: 0, out: "" };
    };
    f.deps.sleep = async (ms) => {
      now.t += ms;
    };
    return { ...f, most: () => most };
  }
  const names = Array.from({ length: 20 }, (_, i) => `p${i + 10}`);

  test("quick skips give their slot back: one tick drains a queue the leases could never hold at once", async () => {
    const dir = care(names);
    const now = { t: T("2026-12-15T10:06:00Z") };
    const t0 = now.t;
    const s = simDeps(now, () => 1_000);
    await runLane(dir, "care", s.deps);
    leases(dir, 2); // two long sessions: 4 slots left, 2 of them reserved
    const r = await dispatch(dir, s.deps);
    expect(r.started.length).toBe(20);
    expect(r.held).toEqual([]);
    expect(s.most()).toBeLessThanOrEqual(2); // never more at once than one pass admits
    expect(now.t - t0).toBeLessThan(50_000);
  });

  test("runs that keep their slot are never overbooked, and the tick ends within its budget", async () => {
    const dir = care(names);
    const now = { t: T("2026-12-15T10:06:00Z") };
    const t0 = now.t;
    const s = simDeps(now, () => 3600_000);
    await runLane(dir, "care", s.deps);
    const r = await dispatch(dir, s.deps);
    expect(r.started.length).toBe(4); // cap 6, 2 kept for urgent/support
    expect(r.held.length).toBe(16);
    expect(now.t - t0).toBeLessThanOrEqual(50_000);
  });

  test("a pause flag set during the tick holds the rest, and an idle queue ends the tick at once", async () => {
    const dir = care(names);
    const now = { t: T("2026-12-15T10:06:00Z") };
    const s = simDeps(now, () => 1_000);
    await runLane(dir, "care", s.deps);
    const sleep = s.deps.sleep as (ms: number) => Promise<void>;
    let naps = 0;
    s.deps.sleep = async (ms) => {
      naps++;
      writeFileSync(join(dir, "PAUSED"), "");
      await sleep(ms);
    };
    const r = await dispatch(dir, s.deps);
    expect(r.started.length).toBe(4);
    expect(r.held.every((h) => h.includes("paused (PAUSED)"))).toBe(true);
    expect(naps).toBe(1); // held on purpose is no reason to look again
  });

  test("a second dispatcher does nothing while one runs, and the lock ends with its holder", async () => {
    const dir = care(["acme"]);
    const now = { t: T("2026-12-15T10:06:00Z") };
    const s = simDeps(now, () => 1_000);
    await runLane(dir, "care", s.deps);
    const holder = new Database(join(dir, "fleet", "dispatch.lock"), { create: true });
    holder.exec("begin exclusive");
    expect((await dispatch(dir, s.deps)).held).toEqual(["another dispatcher is running"]);
    expect(s.started).toEqual([]);
    holder.close(); // what the kernel does for a killed holder
    await dispatch(dir, s.deps);
    expect(s.started).toEqual(["acme-ops-followup"]);
    now.t += 60_000;
    expect((await dispatch(dir, s.deps)).held).toEqual([]); // and the tick gave its own lock back
  });

  test("a unit list that fails between passes starts nothing more", async () => {
    const dir = care(names);
    const now = { t: T("2026-12-15T10:06:00Z") };
    const s = simDeps(now, () => 1_000);
    await runLane(dir, "care", s.deps);
    const units = s.deps.units;
    let reads = 0;
    s.deps.units = () => {
      if (reads++) throw new Error("systemctl list-units failed: exit 1");
      return units();
    };
    const r = await dispatch(dir, s.deps);
    expect(r.started.length).toBe(4);
    expect(r.errors).toEqual(["systemctl list-units failed: exit 1"]);
  });

  test("only an inactive or failed unit has ended; a state nobody listed keeps its lease", () => {
    const row = (u: string, active: string) => `${u}.service loaded ${active} x /bin/bash ${u}.sh --unit-run`;
    const out = ["active", "activating", "deactivating", "refreshing", "failed", "inactive"].map((a) =>
      row(`kit-ap-acme-${a}`, a),
    );
    expect(activeUnits(out.join("\n"))).toEqual([
      "kit-ap-acme-active",
      "kit-ap-acme-activating",
      "kit-ap-acme-deactivating",
      "kit-ap-acme-refreshing",
    ]);
  });

  test("two writers of one product run one after the other in the same tick", async () => {
    const dir = host(
      {
        acme: [
          ["bugfix", "bugfix", "*/5 * * * *"],
          ["feature", "feature", "*/5 * * * *"],
        ],
      },
      { acme: { care: { mode: "fleet" } } },
    );
    const now = { t: T("2026-12-15T10:06:00Z") };
    const s = simDeps(now, () => 1_000);
    await runLane(dir, "care", s.deps);
    await dispatch(dir, s.deps);
    expect(s.started).toEqual(["acme-bugfix", "acme-feature"]);
    expect(s.most()).toBe(1);
  });

  test("an ended run is settled by the next tick with its own end time, not at the reaper's", async () => {
    const dir = care(["acme"]);
    const now = { t: T("2026-12-15T10:06:00Z") };
    const s = simDeps(now, () => 5_000);
    await runLane(dir, "care", s.deps);
    await dispatch(dir, s.deps);
    const ended = now.t + 5_000;
    mkdirSync(join(dir, "last"), { recursive: true });
    const last = join(dir, "last", "acme.ops-followup.json");
    writeFileSync(last, JSON.stringify({ status: "ok", outcome: "nothing" }));
    utimesSync(last, ended / 1000, ended / 1000);
    // a second run of the job that ends without a result of its own never inherits this one
    const old = openQueue(dir);
    old.exec(`insert into items select 'x', product, job, entry, lane, kind, priority, slot, enqueued_at, not_before,
      expires_at, attempt, state, unit, ${ended + 1_000}, null, null, null from items`);
    old.close();
    now.t += 60_000;
    await dispatch(dir, s.deps);
    const db = openQueue(dir);
    const [it, second] = db.query<Item, []>("select * from items order by started_at").all();
    db.close();
    expect([it?.state, it?.outcome, it?.ended_at]).toEqual(["done", "ok/nothing", ended]);
    expect([second?.state, second?.outcome, second?.ended_at]).toEqual(["done", "ended", now.t]);
    expect(JSON.parse(readFileSync(join(dir, "fleet", "status.json"), "utf8")).queue.running).toBe(0);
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

  test("a job's minIntervalH reaches the manifest entry as minIntervalS (host tools read the cadence there)", () => {
    const kinds = { release: "release", bugfix: "bugfix" };
    const rel = makeEntry("acme", "acme-release", "47 6 * * *", "x", kinds, { minIntervalH: { release: 44 } });
    expect(rel.minIntervalS).toBe(44 * 3600);
    expect("minIntervalS" in makeEntry("acme", "acme-bugfix", "0 23 * * *", "x", kinds, { minIntervalH: {} })).toBe(
      false,
    );
    const s = resolveSettings(
      { autopilot: { product: "acme", jobs: [{ id: "release", kind: "release", minIntervalH: 44 }] } },
      mkdtempSync(join(tmpdir(), "kit-minint-")),
      {},
    );
    expect(s.jobs.find((j) => j.id === "release")?.minIntervalH).toBe(44);
    expect(() =>
      resolveSettings(
        { autopilot: { product: "acme", jobs: [{ id: "release", kind: "release", minIntervalH: -1 }] } },
        mkdtempSync(join(tmpdir(), "kit-minint-")),
        {},
      ),
    ).toThrow(/minIntervalH/);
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

  test("platform lane work ranks like support: it starts on one free lease during an urgent burst", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-fleet-p-"));
    const kinds = { "buildq-feedback": "buildq-feedback", "service-care-urgent": "custom", security: "security" };
    const plat = ["buildq-feedback", "service-care-urgent", "security"].map((j) =>
      makeEntry("plat", `plat-${j}`, "*/10 * * * *", join(dir, `kit-ap-plat-${j}.sh`), kinds, { platform: true }),
    );
    expect(plat.map((e) => [e.job, e.priority])).toEqual([
      ["buildq-feedback", 2],
      ["service-care-urgent", 0],
      ["security", 2],
    ]);
    // the same custom kind in another product's custom lane keeps custom's rank
    expect(makeEntry("acme", "acme-templates", "*/10 * * * *", "x", { templates: "templates" }).priority).toBe(7);
    const m: Manifest = {
      version: 1,
      generatedAt: "",
      products: {
        plat: { repo: dir, platform: true, entries: plat.slice(0, 1) },
        acme: {
          repo: join(dir, "acme"),
          entries: [
            makeEntry("acme", "acme-ops-followup", "*/10 * * * *", join(dir, "kit-ap-acme-ops-followup.sh"), {}),
          ],
        },
      },
    };
    writeManifest(dir, m);
    writeFileSync(
      join(dir, "fleet", "owners.json"),
      JSON.stringify({ plat: { platform: { mode: "fleet" } }, acme: { care: { mode: "fleet" } } }),
    );
    const now = { t: T("2026-12-15T10:00:30Z") };
    const f = fakeDeps(now);
    await runLane(dir, "platform", f.deps);
    await runLane(dir, "care", f.deps);
    leases(dir, 4); // the :00 urgent burst holds 4 of 6: a follow-up (4) waits, the platform job does not
    const r = await dispatch(dir, f.deps);
    expect(f.started).toEqual(["plat-buildq-feedback"]);
    expect(r.held.some((h) => h.startsWith("acme|ops-followup") && h.includes("leases 5/6"))).toBe(true);
  });

  test("a queued item past its TTL does not swallow the next slot", async () => {
    const dir = host({ acme: [["bugfix", "bugfix", "*/5 * * * *"]] }, { acme: { care: { mode: "fleet" } } });
    const now = { t: T("2026-12-15T10:12:30Z") };
    const f = fakeDeps(now);
    expect((await runLane(dir, "care", f.deps)).enqueued).toEqual(["acme|bugfix|2026-12-15T10:10"]);
    now.t = T("2026-12-15T10:22:30Z");
    expect((await runLane(dir, "care", f.deps)).skipped).toContain("acme|bugfix|2026-12-15T10:20 skip:already-queued");
    // never admitted: the 10:10 item expired at 10:40, before the dispatcher's next tick marked it
    now.t = T("2026-12-15T10:40:30Z");
    expect((await runLane(dir, "care", f.deps)).enqueued).toEqual(["acme|bugfix|2026-12-15T10:40"]);
    const r = await dispatch(dir, f.deps);
    expect(r.dropped).toEqual(["acme|bugfix|2026-12-15T10:10 expired: waited past its TTL"]);
    expect(f.started).toEqual(["acme-bugfix"]);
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

  test("shadow diff: a slot the first tick looked back to (before --since) is matched, not missed", () => {
    const dir = host({ acme: [["release", "release", "41 * * * *"]] }, { acme: { release: { mode: "shadow" } } });
    const since = T("2026-12-15T14:47:28Z");
    const db = openQueue(dir);
    for (const [slot, at] of [
      ["2026-12-15T14:41:00Z", "2026-12-15T14:50:45Z"],
      ["2026-12-15T15:41:00Z", "2026-12-15T15:50:37Z"],
    ] as const)
      db.query(
        "insert into shadow (key, product, job, lane, slot, decided_at, would) values (?, 'acme', 'release', 'release', ?, ?, 'enqueue')",
      ).run(`acme|release|${slot}`, T(slot), T(at));
    db.query("insert into evals (lane, product, at, ok, note) values ('release', 'acme', ?, 1, '')").run(
      T("2026-12-15T15:50:37Z"),
    );
    db.close();
    const exDb = join(dir, "executions.db");
    const ex = new Database(exDb);
    ex.run("create table executions (job_id text, scheduled_instant text)");
    for (const s of ["2026-12-15T13:41:00Z", "2026-12-15T14:41:00Z", "2026-12-15T15:41:00Z"])
      ex.query("insert into executions values ('j1', ?)").run(s);
    ex.close();
    const jobsFile = join(dir, "jobs.json");
    writeFileSync(
      jobsFile,
      JSON.stringify({ jobs: [{ id: "j1", name: "kit-ap-acme-release", next_run_at: "2026-12-15T16:41:00Z" }] }),
    );
    const d = shadowDiff(dir, jobsFile, exDb, since, T("2026-12-15T16:30:00Z"));
    // 14:41 fired 6 min before the shadow started, inside the first tick's look-back: both sides saw it
    expect(d.rows.find((r) => r.job === "release")).toMatchObject({ legacy: 2, shadow: 2, missed: [], extra: [] });
  });
});

describe("final review fixes (2026-12-15)", () => {
  const ledger = (dir: string) => {
    const db = new Database(join(dir, "ledger.db"));
    db.exec("create table runs (run_id text, product text, job text, status text, outcome text, started_at integer)");
    return db;
  };

  test("breaker: a daily job failing 3 days in a row opens; until is never before openedAt; old ones are dropped", () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-fleet-b2-"));
    const db = ledger(dir);
    const now = T("2026-12-15T10:00:00Z");
    for (const h of [1, 25, 49])
      db.query("insert into runs values (?, 'acme', 'blog', 'failed', 'gate_failed', ?)").run(
        `b${h}`,
        now - h * 3600_000,
      );
    // an hourly job whose 3 failures are 10 h old: a hold counted from them is over, so nothing is written
    for (const h of [10, 11, 12])
      db.query("insert into runs values (?, 'acme', 'feature', 'failed', 'agent_error', ?)").run(
        `f${h}`,
        now - h * 3600_000,
      );
    db.close();
    const m: Manifest = {
      version: 1,
      generatedAt: "",
      products: {
        acme: {
          repo: dir,
          entries: [
            makeEntry("acme", "acme-blog", "0 9 * * *", "x", {}),
            makeEntry("acme", "acme-feature", "0 * * * *", "x", {}),
          ],
        },
      },
    };
    const b = computeBreakers(join(dir, "ledger.db"), m, {}, now);
    expect(Object.keys(b)).toEqual(["acme|blog|gate_failed"]);
    const x = b["acme|blog|gate_failed"] as { openedAt: number; until: number };
    expect(x.until).toBeGreaterThan(x.openedAt);
    // held past the next daily slot (period x 1.5 from the last failure), then the next slot is the trial
    expect(x.until).toBe(now - 3600_000 + 36 * 3600_000);
    // a stale entry from an older reaper (until before openedAt) is not kept
    const stale = { "acme|feature|agent_error": { openedAt: now, until: now - 4 * 3600_000, fails: 3, reason: "" } };
    expect(computeBreakers(join(dir, "ledger.db"), m, stale, now)["acme|feature|agent_error"]).toBeUndefined();
  });

  test("breaker: settling the failure closes it, so the job's next slot runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-fleet-b3-"));
    const db = ledger(dir);
    const now = T("2026-12-15T10:00:00Z");
    const add = (id: string, status: string, outcome: string, h: number) =>
      db.query("insert into runs values (?, 'acme', 'bugfix', ?, ?, ?)").run(id, status, outcome, now - h * 3600_000);
    for (const h of [1, 2, 3]) add(`b${h}`, "failed", "deploy_failed", h);
    const m: Manifest = {
      version: 1,
      generatedAt: "",
      products: { acme: { repo: dir, entries: [makeEntry("acme", "acme-bugfix", "0 3 * * *", "x", {})] } },
    };
    const open = () => Object.keys(computeBreakers(join(dir, "ledger.db"), m, {}, now));
    expect(open()).toEqual(["acme|bugfix|deploy_failed"]);
    add("b1.closed", "ok", "decided", 0);
    expect(open()).toEqual([]);
    // a new failure after the settled one starts a new count
    add("b0", "failed", "deploy_failed", 0.5);
    expect(open()).toEqual([]);
    db.close();
  });

  test("lastStart: a run that ENDED after the next slot does not mark that slot as already run", async () => {
    const dir = host({ acme: [["bugfix", "bugfix", "0 * * * *"]] }, { acme: { care: { mode: "fleet" } } });
    const now = { t: T("2026-12-15T11:05:00Z") };
    const f = fakeDeps(now);
    const { utimesSync } = await import("node:fs");
    mkdirSync(join(dir, "last"), { recursive: true });
    mkdirSync(join(dir, "started"), { recursive: true });
    // started 10:00 for the 10:00 slot, ended 11:02 (after the 11:00 slot)
    writeFileSync(join(dir, "started", "acme.bugfix"), "");
    utimesSync(
      join(dir, "started", "acme.bugfix"),
      new Date(T("2026-12-15T10:00:30Z")),
      new Date(T("2026-12-15T10:00:30Z")),
    );
    writeFileSync(join(dir, "last", "acme.bugfix.json"), "{}");
    utimesSync(
      join(dir, "last", "acme.bugfix.json"),
      new Date(T("2026-12-15T11:02:00Z")),
      new Date(T("2026-12-15T11:02:00Z")),
    );
    const db = openQueue(dir);
    db.query("insert into evals (lane, product, at, ok, note) values ('care', 'acme', ?, 1, '')").run(
      T("2026-12-15T10:55:00Z"),
    );
    db.close();
    const r = await runLane(dir, "care", f.deps);
    expect(r.enqueued).toEqual(["acme|bugfix|2026-12-15T11:00"]);
  });

  test("reap: a fleet entry whose expected slot neither ran nor was decided turns its product's freshness red", async () => {
    const dir = host(
      {
        acme: [
          ["blog", "blog", "0 6 * * *"],
          ["bugfix", "bugfix", "*/30 * * * *"],
        ],
      },
      {
        acme: {
          growth: { mode: "fleet", since: "2026-12-10T00:00:00Z" },
          care: { mode: "fleet", since: "2026-12-10T00:00:00Z" },
        },
      },
    );
    const now = { t: T("2026-12-15T10:00:00Z") };
    const f = fakeDeps(now);
    const db = openQueue(dir);
    for (const l of ["growth", "care"])
      db.query("insert into evals (lane, product, at, ok, note) values (?, 'acme', ?, 1, '')").run(
        l,
        now.t - 5 * 60_000,
      );
    // bugfix ran its 09:00 and 09:30 slots through the queue; blog's 06:00 slot left no trace at all
    for (const sl of ["09:00", "09:30"])
      db.query(
        `insert into items (key, product, job, entry, lane, kind, priority, slot, enqueued_at, not_before, expires_at,
          state) values (?, 'acme', 'bugfix', 'acme-bugfix', 'care', 'bugfix', 3, ?, ?, ?, ?, 'done')`,
      ).run(`acme|bugfix|${sl}`, T(`2026-12-15T${sl}:00Z`), T(`2026-12-15T${sl}:00Z`), 0, now.t + 3600_000);
    db.close();
    const r = await reap(dir, f.deps);
    expect(r.fresh.acme).toContain("blog");
    expect(r.fresh.acme).not.toContain("bugfix");
    const c = f.checks.find((x) => x.slug === "kit-fresh-acme");
    expect(c?.ok).toBe(false);
    expect(c?.message).toContain("expected step did not run: blog@2026-12-15T06:00");
    // the run happened (runner start marker after the slot): fresh again
    mkdirSync(join(dir, "started"), { recursive: true });
    writeFileSync(join(dir, "started", "acme.blog"), "");
    const { utimesSync } = await import("node:fs");
    utimesSync(
      join(dir, "started", "acme.blog"),
      new Date(T("2026-12-15T06:01:00Z")),
      new Date(T("2026-12-15T06:01:00Z")),
    );
    expect((await reap(dir, f.deps)).fresh.acme).toBe("ok");
  });

  test("freshness never flags a slot that was decided: pause skip, held past its TTL, entry added after it", async () => {
    const dir = host(
      { acme: [["blog", "blog", "0 6 * * *"]] },
      { acme: { growth: { mode: "fleet", since: "2026-12-10T00:00:00Z" } } },
    );
    const now = { t: T("2026-12-15T06:05:00Z") };
    const f = fakeDeps(now);
    // paused at the 06:00 slot: the lane records the skip as a decision
    mkdirSync(join(dir, "fleet", "paused"), { recursive: true });
    writeFileSync(join(dir, "fleet", "paused", "acme.blog"), "");
    expect((await runLane(dir, "growth", f.deps)).skipped[0]).toContain("skip:paused");
    rmSync(join(dir, "fleet", "paused", "acme.blog"));
    now.t = T("2026-12-15T10:00:00Z");
    const db = openQueue(dir);
    db.query("update evals set at = ?").run(now.t - 60_000);
    db.close();
    expect((await reap(dir, f.deps)).fresh.acme).toBe("ok");
    // next day: queued, held by a breaker until it expired -> dropped (held), not "did not run"
    now.t = T("2026-12-16T06:05:00Z");
    await runLane(dir, "growth", f.deps);
    writeFileSync(
      join(dir, "fleet", "breakers.json"),
      JSON.stringify({
        "acme|blog|gate_failed": { openedAt: now.t, until: T("2026-12-17T12:00:00Z"), fails: 3, reason: "" },
      }),
    );
    now.t = T("2026-12-17T07:00:00Z");
    await reap(dir, f.deps);
    const q = openQueue(dir);
    expect(q.query("select state from items where key = 'acme|blog|2026-12-16T06:00'").get()).toEqual({
      state: "dropped",
    });
    q.query("update evals set at = ?").run(now.t - 60_000);
    q.close();
    writeFileSync(join(dir, "fleet", "breakers.json"), "{}");
    // the 07:00 tick: the 06:00 slot of 12-17 is not seen yet; an entry added after the slot is not expected
    const m = JSON.parse(readFileSync(join(dir, "fleet", "manifest.json"), "utf8")) as Manifest;
    (m.products.acme?.entries[0] as { addedAt?: string }).addedAt = "2026-12-17T06:30:00Z";
    writeManifest(dir, m);
    expect((await reap(dir, f.deps)).fresh.acme).toBe("ok");
  });

  test("retry and follow-up admission: a paused or breaker-held job is not started again, its marker waits", async () => {
    const dir = host({ acme: [["bugfix", "bugfix", "0 * * * *"]] }, { acme: { care: { mode: "fleet" } } });
    const now = T("2026-12-15T10:00:00Z");
    expect(fleetHold(dir, "acme", "bugfix", now)).toBeNull();
    mkdirSync(join(dir, "fleet", "paused"), { recursive: true });
    writeFileSync(join(dir, "fleet", "paused", "acme.care"), "");
    expect(fleetHold(dir, "acme", "bugfix", now)).toBe("paused (fleet/paused/acme.care)");
    rmSync(join(dir, "fleet", "paused", "acme.care"));
    writeFileSync(
      join(dir, "fleet", "breakers.json"),
      JSON.stringify({
        "acme|bugfix|gate_failed": { openedAt: now - 60_000, until: now + 3600_000, fails: 3, reason: "" },
      }),
    );
    expect(fleetHold(dir, "acme", "bugfix", now)).toContain("breaker gate_failed");
    // `autopilot retry`: the held job is not run; its marker moves on (no tight loop), and is kept
    mkdirSync(join(dir, "retry"), { recursive: true });
    const marker = join(dir, "retry", "acme.bugfix.json");
    writeFileSync(
      marker,
      JSON.stringify({ job: "bugfix", first_at: now - 60_000, busy: 1, next_at: now - 1, run_id: "r1" }),
    );
    const s = { stateDir: dir, product: "acme", jobs: [{ id: "bugfix", schedule: "hourly" }] } as unknown as Settings;
    const out = await retryBusy(s, {}, now);
    expect(out).toEqual([{ job: "bugfix", outcome: expect.stringContaining("held: breaker gate_failed") }]);
    expect(JSON.parse(readFileSync(marker, "utf8")).next_at).toBe(now + 30 * 60_000);
  });
});
