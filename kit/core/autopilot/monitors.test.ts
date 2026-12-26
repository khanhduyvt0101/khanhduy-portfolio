// `autopilot monitors` (src/monitors.ts): the scheduled jobs' watch monitor config, registered without a check-in.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSettings } from "./src/config.ts";
import { monitorConfig, queueMin, syncMonitors } from "./src/monitors.ts";
import { sendCheckIn } from "./src/outbox.ts";
import type { AutopilotConfig } from "./src/types.ts";

const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "kit-monitors-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Mon = Record<string, unknown> & { slug: string };
const calls: { method: string; path: string; body: Record<string, unknown> | null; auth: string | null }[] = [];
let monitors: Mon[] = [];
let old = false; // a watch from before PUT /v1/monitors
let busy = 0; // PUTs answered 503 (storage busy) before the next one succeeds
let batchDown = 0; // batch POSTs answered 503 (watch restarting) before the next one succeeds
let batchStatus = 503;
const watch = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const body = req.method === "PUT" || req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : null;
    calls.push({ method: req.method, path: u.pathname + u.search, body, auth: req.headers.get("authorization") });
    if (req.method === "GET" && u.pathname === "/v1/monitors")
      return Response.json(monitors.filter((m) => !m.project || m.project === u.searchParams.get("project")));
    if (req.method === "POST" && u.pathname === "/v1/batch") {
      if (batchDown > 0) {
        batchDown--;
        return Response.json({ error: "unavailable" }, { status: batchStatus });
      }
      return Response.json({ ok: true });
    }
    if (req.method === "PUT" && busy > 0) {
      busy--;
      return Response.json({ error: "storage busy, retry later" }, { status: 503 });
    }
    if (req.method === "PUT" && !old) return Response.json({ slug: u.pathname.split("/").pop(), status: "ok" });
    return Response.json({ error: "not found" }, { status: 404 });
  },
});
afterAll(() => watch.stop(true));

const settings = (extra: Partial<AutopilotConfig> = {}, env: Record<string, string> = {}) =>
  resolveSettings(
    {
      autopilot: {
        product: "acme",
        stateDir: join(dir, "state"),
        environment: "production",
        hostCaps: ["linux"],
        watch: { url: `http://localhost:${watch.port}` },
        jobs: [
          { id: "marketing", kind: "custom", schedule: "30 3 * * 1,4", timeoutMin: 75, merge: "none" },
          { id: "bugfix", kind: "bugfix", schedule: "daily 01:13" },
          { id: "ios-release", kind: "release", schedule: "hourly :07", needs: ["xcode"] },
          { id: "ondemand", kind: "custom", merge: "none" },
        ],
        ...extra,
      },
    },
    dir,
    env,
  );
const env = { WATCH_WRITE_TOKEN: "wt_acme" };
const remote = (slug: string, schedule: string, margin: number, extra: Record<string, unknown> = {}): Mon => ({
  slug,
  schedule,
  schedule_type: "crontab",
  timezone: "UTC",
  checkin_margin: margin,
  max_runtime: margin,
  disabled: false,
  status: "ok",
  ...extra,
});

test("the check-in and the sync carry one config", () => {
  const s = settings();
  expect(monitorConfig(s.jobs[0]!)).toEqual({
    schedule: "30 3 * * 1,4",
    timezone: "UTC",
    checkin_margin: 105,
    max_runtime: 105,
  });
});

test("changed and missing monitors are put, up-to-date ones kept, removed jobs disabled (only ones this runner ran)", async () => {
  const s = settings();
  // this runner has started marketing, bugfix and a job that has since been removed from kit.config
  mkdirSync(join(s.stateDir, "last"), { recursive: true });
  for (const j of ["marketing", "bugfix", "old-job", "ondemand"])
    writeFileSync(join(s.stateDir, "last", `acme.${j}.json`), "{}");
  // another product's file with this product's id as a prefix: never read as ours
  writeFileSync(join(s.stateDir, "last", "acme-platform.care.json"), "{}");
  monitors = [
    remote("autopilot-acme-marketing", "30 3 * * *", 105, { status: "missed" }), // the old daily schedule
    remote("autopilot-acme-bugfix", "13 1 * * *", monitorConfig(s.jobs[1]!).checkin_margin), // up to date
    remote("autopilot-acme-old-job", "0 2 * * 1", 90),
    remote("autopilot-acme-platform-care", "3 23 * * *", 90), // another runner's slug with our prefix
    remote("autopilot-acme-ios-release", "7 * * * *", 90), // needs xcode: another host runs it
  ];
  calls.length = 0;
  const dry = await syncMonitors(s, env, { dryRun: true, prune: true });
  expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  expect(dry.actions.filter((a) => a.action !== "keep").map((a) => [a.action, a.slug])).toEqual([
    ["update", "autopilot-acme-marketing"],
    ["disable", "autopilot-acme-old-job"],
  ]);

  calls.length = 0;
  const r = await syncMonitors(s, env, { prune: true });
  expect(r.errors).toBe(0);
  const puts = calls.filter((c) => c.method === "PUT");
  expect(puts.map((c) => [c.path, c.body])).toEqual([
    [
      "/v1/monitors/autopilot-acme-marketing?project=acme",
      { schedule: "30 3 * * 1,4", timezone: "UTC", checkin_margin: 105, max_runtime: 105, environment: "production" },
    ],
    ["/v1/monitors/autopilot-acme-old-job?project=acme", { schedule: "0 2 * * 1", disabled: true }],
  ]);
  expect(puts.every((c) => c.auth === "Bearer wt_acme")).toBe(true);
  // nothing that is a check-in, ever
  expect(calls.some((c) => c.path.startsWith("/v1/batch"))).toBe(false);

  // --off (the host stops scheduling the product): every monitor this runner started is disabled, no other
  calls.length = 0;
  const off = await syncMonitors(s, env, { off: true });
  expect(off.actions.map((a) => [a.action, a.slug]).sort()).toEqual([
    ["disable", "autopilot-acme-bugfix"],
    ["disable", "autopilot-acme-marketing"],
    ["disable", "autopilot-acme-old-job"],
  ]);

  // a job never started gets its monitor before its first run; without --prune nothing is disabled
  monitors = monitors.filter((m) => m.slug !== "autopilot-acme-bugfix");
  calls.length = 0;
  const c = await syncMonitors(s, env);
  expect(c.actions.find((a) => a.slug === "autopilot-acme-bugfix")?.action).toBe("create");
  expect(calls.filter((x) => x.method === "PUT").map((x) => x.path.split("?")[0])).toEqual([
    "/v1/monitors/autopilot-acme-marketing",
    "/v1/monitors/autopilot-acme-bugfix",
  ]);
});

test("a job dropped before its first start: its monitor is disabled by --prune and by --off", async () => {
  const s = settings({ stateDir: join(dir, "never-started") });
  const bugfix = monitorConfig(s.jobs[1]!);
  const live = [
    remote("autopilot-acme-marketing", "30 3 * * 1,4", 105),
    remote("autopilot-acme-bugfix", "13 1 * * *", bugfix.checkin_margin),
    remote("autopilot-acme-platform-care", "3 23 * * *", 90), // another runner's slug with our prefix
  ];
  // a dry run registers nothing: the monitors stay unknown
  monitors = [];
  await syncMonitors(s, env, { dryRun: true });
  monitors = live;
  expect((await syncMonitors(s, env, { off: true, dryRun: true })).actions).toEqual([]);

  monitors = [];
  await syncMonitors(s, env); // both created, neither job has ever started
  monitors = live;
  const off = await syncMonitors(s, env, { off: true, dryRun: true });
  expect(off.actions.map((a) => [a.action, a.slug]).sort()).toEqual([
    ["disable", "autopilot-acme-bugfix"],
    ["disable", "autopilot-acme-marketing"],
  ]);

  // marketing leaves kit.config before its first slot
  const dropped = settings({ stateDir: s.stateDir, jobs: [{ id: "bugfix", kind: "bugfix", schedule: "daily 01:13" }] });
  calls.length = 0;
  const r = await syncMonitors(dropped, env, { prune: true });
  expect(r.actions.filter((a) => a.action !== "keep").map((a) => [a.action, a.slug])).toEqual([
    ["disable", "autopilot-acme-marketing"],
  ]);
  expect(calls.filter((c) => c.method === "PUT").map((c) => c.path)).toEqual([
    "/v1/monitors/autopilot-acme-marketing?project=acme",
  ]);
});

test("old watch: reported as unsupported, never replaced by a check-in; non-production runners skip", async () => {
  monitors = [remote("autopilot-acme-marketing", "30 3 * * *", 105)];
  old = true;
  calls.length = 0;
  const r = await syncMonitors(settings(), env, { prune: true });
  old = false;
  expect(r.unsupported).toBe(true);
  expect(r.errors).toBeGreaterThan(0);
  expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1); // stops asking after the first 404
  expect(calls.some((c) => c.path.startsWith("/v1/batch"))).toBe(false);

  calls.length = 0;
  expect((await syncMonitors(settings({ environment: "development" }), env)).skipped).toContain("production only");
  expect((await syncMonitors(settings(), {})).skipped).toContain("WATCH_WRITE_TOKEN");
  expect(calls).toHaveLength(0);
});

test("watch storage busy (503): retried once, then counted as failed", async () => {
  monitors = [remote("autopilot-acme-marketing", "30 3 * * *", 105)];
  const s = settings();
  busy = 1;
  calls.length = 0;
  const ok = await syncMonitors(s, env, { retryMs: 1 });
  expect(ok.errors).toBe(0);
  expect(calls.filter((c) => c.method === "PUT")).toHaveLength(3); // marketing twice, bugfix once (create)
  busy = 2;
  const bad = await syncMonitors(s, env, { retryMs: 1 });
  expect(bad.errors).toBe(1);
  expect(bad.actions.find((a) => a.slug === "autopilot-acme-marketing")?.error).toContain("HTTP 503");
  busy = 0;
});

test("a job the scheduler holds paused gets its monitor disabled (no false missed); the sync after resume enables it", async () => {
  const s = settings();
  const bugfix = monitorConfig(s.jobs[1]!);
  monitors = [
    remote("autopilot-acme-marketing", "30 3 * * 1,4", 105, { status: "missed" }),
    remote("autopilot-acme-bugfix", "13 1 * * *", bugfix.checkin_margin),
  ];
  calls.length = 0;
  const paused = await syncMonitors(s, env, { prune: true, paused: ["marketing"] });
  expect(paused.errors).toBe(0);
  expect(paused.actions.filter((a) => a.action !== "keep").map((a) => [a.action, a.slug])).toEqual([
    ["pause", "autopilot-acme-marketing"],
  ]);
  expect(calls.filter((c) => c.method === "PUT").map((c) => [c.path.split("?")[0], c.body])).toEqual([
    [
      "/v1/monitors/autopilot-acme-marketing",
      {
        schedule: "30 3 * * 1,4",
        timezone: "UTC",
        checkin_margin: 105,
        max_runtime: 105,
        environment: "production",
        disabled: true,
      },
    ],
  ]);
  // still paused: nothing to change; the nightly sync must not enable it while the job stays paused
  monitors[0] = { ...monitors[0]!, disabled: true, status: "disabled" };
  calls.length = 0;
  const again = await syncMonitors(s, env, { prune: true, paused: ["marketing"] });
  expect(again.actions.every((a) => a.action === "keep")).toBe(true);
  expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  // resumed (no longer in the paused list): enabled again with its config
  calls.length = 0;
  const resumed = await syncMonitors(s, env, { prune: true });
  expect(resumed.actions.filter((a) => a.action !== "keep").map((a) => [a.action, a.slug])).toEqual([
    ["update", "autopilot-acme-marketing"],
  ]);
  expect(calls.find((c) => c.method === "PUT")?.body?.disabled).toBe(false);
});

test("a job with its own watch project: monitor and check-in there (its key), never in the product's", async () => {
  const s = settings({
    jobs: [
      { id: "bugfix", kind: "bugfix", schedule: "daily 01:13" },
      {
        id: "svc-care",
        kind: "custom",
        schedule: "daily 23:03",
        merge: "none",
        watch: { project: "svc", keyEnv: "WATCH_KEY_SVC" },
      },
    ],
  });
  mkdirSync(join(s.stateDir, "last"), { recursive: true });
  writeFileSync(join(s.stateDir, "last", "acme.svc-care.json"), "{}");
  // the old monitor in the product's project (before the move) is left alone: the job is still configured
  monitors = [remote("autopilot-acme-svc-care", "3 23 * * *", 90, { project: "acme" })];
  calls.length = 0;
  const r = await syncMonitors(s, env, { prune: true });
  expect(r.errors).toBe(0);
  expect(calls.filter((c) => c.method === "GET").map((c) => c.path)).toEqual([
    "/v1/monitors?project=acme",
    "/v1/monitors?project=svc",
  ]);
  expect(calls.filter((c) => c.method === "PUT").map((c) => c.path)).toEqual([
    "/v1/monitors/autopilot-acme-bugfix?project=acme",
    "/v1/monitors/autopilot-acme-svc-care?project=svc",
  ]);
  // --off reaches the moved monitor in its own project
  monitors = [remote("autopilot-acme-svc-care", "3 23 * * *", 90, { project: "svc" })];
  calls.length = 0;
  const off = await syncMonitors(s, env, { off: true });
  expect(off.actions.filter((a) => a.action === "disable").map((a) => a.slug)).toContain("autopilot-acme-svc-care");
  expect(calls.some((c) => c.method === "PUT" && c.path === "/v1/monitors/autopilot-acme-svc-care?project=svc")).toBe(
    true,
  );

  const keys = { WATCH_KEY: "wk_acme", WATCH_KEY_SVC: "wk_svc" };
  calls.length = 0;
  expect(await sendCheckIn(s, s.jobs.find((j) => j.id === "svc-care")!, { status: "ok", outcome: "done" }, keys)).toBe(
    true,
  );
  expect(await sendCheckIn(s, s.jobs.find((j) => j.id === "bugfix")!, { status: "ok", outcome: "done" }, keys)).toBe(
    true,
  );
  expect(calls.filter((c) => c.path === "/v1/batch").map((c) => c.auth)).toEqual(["Bearer wk_svc", "Bearer wk_acme"]);
  expect(() => settings({ jobs: [{ id: "x", kind: "custom", watch: { project: "svc", keyEnv: "" } }] })).toThrow(
    "watch needs both project and keyEnv",
  );
});

test("a job a fleet lane dispatches gets its queue time on the margin (sync and check-in alike); legacy lanes do not", async () => {
  const s = settings({ stateDir: join(dir, "fleet-state") });
  const fleet = join(s.stateDir, "fleet");
  mkdirSync(fleet, { recursive: true });
  const entry = (job: string, lane: string, priority: number, cron: string) => ({
    id: `acme-${job}`,
    job,
    kind: job,
    lane,
    priority,
    cron,
    shim: `/x/kit-ap-acme-${job}.sh`,
  });
  writeFileSync(
    join(fleet, "manifest.json"),
    JSON.stringify({
      version: 1,
      generatedAt: new Date().toISOString(),
      products: {
        acme: {
          repo: dir,
          entries: [entry("marketing", "custom", 7, "30 3 * * 1,4"), entry("bugfix", "care", 3, "13 1 * * *")],
        },
      },
    }),
  );
  // custom is fleet-owned (queue TTL 24 h); care still runs from the product's own scheduler jobs
  writeFileSync(
    join(fleet, "owners.json"),
    JSON.stringify({ acme: { custom: { mode: "fleet" }, care: { mode: "legacy" } } }),
  );
  expect(monitorConfig(s.jobs[0]!, queueMin(s, "marketing"))).toEqual({
    schedule: "30 3 * * 1,4",
    timezone: "UTC",
    checkin_margin: 105 + 24 * 60,
    max_runtime: 105,
  });
  expect(queueMin(s, "bugfix")).toBe(0);
  expect(queueMin(s, "ondemand")).toBe(0); // not in the manifest

  monitors = [];
  calls.length = 0;
  await syncMonitors(s, env);
  const put = (slug: string) =>
    calls.find((c) => c.method === "PUT" && c.path.startsWith(`/v1/monitors/${slug}?`))?.body;
  expect(put("autopilot-acme-marketing")?.checkin_margin).toBe(105 + 24 * 60);
  expect(put("autopilot-acme-bugfix")?.checkin_margin).toBe(monitorConfig(s.jobs[1]!).checkin_margin);

  calls.length = 0;
  await sendCheckIn(s, s.jobs[0]!, { status: "ok", outcome: "done" }, { WATCH_KEY: "wk_acme" });
  const sent = calls.find((c) => c.path === "/v1/batch")?.body as {
    items: { monitor_config: { checkin_margin: number } }[];
  };
  expect(sent.items[0]!.monitor_config.checkin_margin).toBe(105 + 24 * 60);

  // the cut-over is rolled back: the scheduler starts the job on the slot again, the margin is the job's own
  writeFileSync(join(fleet, "owners.json"), JSON.stringify({ acme: { custom: { mode: "legacy" } } }));
  expect(queueMin(s, "marketing")).toBe(0);
});

test("a check-in that meets a restarting watch (503) is tried again and lands; a 4xx is not retried", async () => {
  const s = settings();
  const job = s.jobs[0]!;
  const keys = { WATCH_KEY: "wk_acme" };
  const batches = () => calls.filter((c) => c.path === "/v1/batch").length;
  // pilotfuel 12-21 06:13Z: watch answered 503 for ~10 s, the single try was lost, the slot showed `missed` 2 h
  calls.length = 0;
  batchDown = 2;
  batchStatus = 503;
  expect(await sendCheckIn(s, job, { status: "skipped", outcome: "precheck_infra" }, keys, Date.now(), [1, 1, 1])).toBe(
    true,
  );
  expect(batches()).toBe(3);
  // down longer than the retry budget: gives up (best effort), never throws
  calls.length = 0;
  batchDown = 10;
  expect(await sendCheckIn(s, job, { status: "ok", outcome: "done" }, keys, Date.now(), [1, 1])).toBe(false);
  expect(batches()).toBe(3);
  // a refused item: one try only
  calls.length = 0;
  batchDown = 1;
  batchStatus = 400;
  expect(await sendCheckIn(s, job, { status: "ok", outcome: "done" }, keys, Date.now(), [1, 1, 1])).toBe(false);
  expect(batches()).toBe(1);
  batchDown = 0;
  batchStatus = 503;
});
