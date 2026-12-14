import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  monitorBudget,
  type RolloutDriver,
  rollout,
  SPLIT_RETRY_DELAYS_MS,
  type Split,
  splitTraffic,
  trySplit,
  workersDriver,
  wranglerErrorTail,
} from "./src/index.ts";

const worker = { cwd: ".", config: "wrangler.jsonc", name: "demo-api" };
const notVisible = `✘ [ERROR] A request to the Cloudflare API (/accounts/x/workers/scripts/demo-api/versions/v2) failed.

  The requested Worker version could not be found, please check the ID being passed and try again. [code: 100146]

  If you think this is a bug, please open an issue at: https://github.com/cloudflare/workers-sdk/issues/new/choose`;
const forbidden = "✘ [ERROR] Authentication error [code: 10000]";

const dirs: string[] = [];
const savedPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = savedPath;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fake `bunx` on PATH: the first `failures` wrangler calls print `error` and fail, later ones succeed. */
function fakeWrangler(failures: number, error: string) {
  const dir = mkdtempSync(join(tmpdir(), "kit-split-retry-"));
  dirs.push(dir);
  const count = join(dir, "count");
  writeFileSync(count, "0");
  writeFileSync(join(dir, "error.txt"), error);
  writeFileSync(
    join(dir, "bunx"),
    `#!/bin/sh
n=$(($(cat "${count}") + 1)); echo "$n" > "${count}"; echo "$*" >> "${join(dir, "calls")}"
if [ "$n" -le ${failures} ]; then cat "${join(dir, "error.txt")}" >&2; exit 1; fi
echo "Deployed demo-api version"
`,
  );
  chmodSync(join(dir, "bunx"), 0o755);
  process.env.PATH = `${dir}:${savedPath}`;
  return { calls: () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n") };
}

const split: Split[] = [
  { id: "v2", percentage: 10 },
  { id: "v1", percentage: 90 },
];

test("a version the deploy API cannot see yet (code 100146) is split again after bounded pauses", () => {
  const host = fakeWrangler(2, notVisible);
  const pauses: number[] = [];
  const lines: string[] = [];
  const result = trySplit({ dryRun: false }, worker, split, "stage 10% abc", {
    delaysMs: [3_000, 6_000, 12_000],
    sleep: (ms) => pauses.push(ms),
    log: (line) => lines.push(line),
  });
  expect(result).toMatchObject({ ok: true, attempts: 3 });
  expect(pauses).toEqual([3_000, 6_000]);
  expect(host.calls()).toHaveLength(3);
  expect(host.calls()[0]).toContain(
    "wrangler versions deploy v2@10% v1@90% -c wrangler.jsonc -y --message stage 10% abc",
  );
  expect(lines.join("\n")).toContain("code 100146");
});

test("still not visible after every retry: refused with wrangler's error, not a bare 'refused'", () => {
  const host = fakeWrangler(9, notVisible);
  const pauses: number[] = [];
  const result = trySplit({ dryRun: false }, worker, split, "stage 10% abc", {
    delaysMs: [1, 2],
    sleep: (ms) => pauses.push(ms),
    log: () => {},
  });
  expect(result.ok).toBe(false);
  expect(result.attempts).toBe(3);
  expect(pauses).toEqual([1, 2]);
  expect(host.calls()).toHaveLength(3);
  expect(result.detail).toContain("The requested Worker version could not be found");
  expect(result.detail).toContain("[code: 100146]");
  expect(result.detail).not.toContain("open an issue");
});

test("the default window waits about 2 min for the version, bounded; the refusal names the error, not the banner", () => {
  // live: a release whose version stayed invisible for the 21 s of 3/6/12 s pauses rolled back (exit 5)
  const host = fakeWrangler(
    99,
    `⛅️ wrangler 4.156.0\n├ Fetching latest deployment\n\u001b[31m✘ \u001b[41;31m[\u001b[41;97mERROR\u001b[41;31m]\u001b[0m ${notVisible.split("\n").slice(2).join("\n")}`,
  );
  const pauses: number[] = [];
  const result = trySplit({ dryRun: false }, worker, split, "m", { sleep: (ms) => pauses.push(ms), log: () => {} });
  expect(pauses).toEqual(SPLIT_RETRY_DELAYS_MS);
  const total = pauses.reduce((a, b) => a + b, 0);
  expect(total).toBeGreaterThanOrEqual(120_000);
  expect(total).toBeLessThanOrEqual(180_000);
  expect(result).toMatchObject({ ok: false, attempts: SPLIT_RETRY_DELAYS_MS.length + 1 });
  expect(host.calls()).toHaveLength(SPLIT_RETRY_DELAYS_MS.length + 1);
  expect(result.detail).toContain("[code: 100146]");
  expect(result.detail).not.toContain("Fetching latest deployment");
  // no error block at all: the last lines, not wrangler's banner
  expect(wranglerErrorTail("⛅️ wrangler 4\n├ Fetching latest deployment\nfetch failed: socket hang up", 1)).toBe(
    "fetch failed: socket hang up",
  );
});

test("any other refusal returns at once, without a retry", () => {
  const host = fakeWrangler(2, forbidden);
  const pauses: number[] = [];
  const result = trySplit({ dryRun: false }, worker, split, "m", { sleep: (ms) => pauses.push(ms), log: () => {} });
  expect(result).toMatchObject({ ok: false, attempts: 1 });
  expect(result.detail).toContain("Authentication error [code: 10000]");
  expect(pauses).toEqual([]);
  expect(host.calls()).toHaveLength(1);
  expect(() => splitTraffic({ dryRun: false }, worker, split, "m")).toThrow("Authentication error");
});

test("rollout puts the host's reason into the refused detail", async () => {
  fakeWrangler(9, forbidden);
  const driver = workersDriver({ dryRun: false }, worker, "abc");
  let clock = 0;
  const result = await rollout({
    name: "demo-api",
    release: "abc",
    driver: { ...driver, current: () => "v1", upload: () => "v2" },
    health: async () => ({ ok: true, detail: "ok" }),
    log: () => {},
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  expect(result.outcome).toBe("rolled-back");
  expect(result.detail).toBe("traffic split to 10% was refused: ✘ [ERROR] Authentication error [code: 10000]");
});

/** Three components of one release, each uploading for `uploadMs` (fake clock) before its canary. */
function component(name: string, clock: { t: number }, uploadMs: number, splits: string[]) {
  const driver: RolloutDriver = {
    current: () => `${name}-v1`,
    upload: () => {
      clock.t += uploadMs;
      return `${name}-v2`;
    },
    split: (parts) => {
      splits.push(`${name}:${parts.map((p) => `${p.id}@${p.percentage}`).join(",")}`);
      return true;
    },
  };
  return {
    name,
    release: "abc",
    driver,
    health: async () => ({ ok: true, detail: "ok" }),
    observeMs: 45_000,
    pollMs: 15_000,
    log: () => {},
    now: () => clock.t,
    sleep: async (ms: number) => {
      clock.t += ms;
    },
  };
}

test("a shared monitoring budget charges canaries and proofs only, not uploads between components", async () => {
  // 2026-12-09: three Workers with a slow third upload (84 s) ran out of one wall-clock 5-minute deadline.
  const clock = { t: 0 };
  const splits: string[] = [];
  const budget = monitorBudget();
  for (const [name, uploadMs] of [
    ["api", 15_000],
    ["web", 11_000],
    ["app", 84_000],
  ] as const) {
    const result = await rollout({ ...component(name, clock, uploadMs, splits), budget });
    expect(result).toMatchObject({ outcome: "deployed", reached: [10, 100] });
  }
  expect(budget.spentMs).toBe(135_000);
  expect(clock.t).toBe(135_000 + 110_000);
});

test("a used-up budget uploads nothing; a short one rolls the canary back at the deadline", async () => {
  const clock = { t: 0 };
  const splits: string[] = [];
  const spent = monitorBudget(60_000);
  spent.spentMs = 60_000;
  const none = await rollout({ ...component("app", clock, 1_000, splits), budget: spent });
  expect(none).toMatchObject({ outcome: "failed", reached: [] });
  expect(none.detail).toContain("budget used up");
  expect(clock.t).toBe(0);
  expect(splits).toEqual([]);

  const short = monitorBudget(60_000);
  short.spentMs = 40_000;
  const late = await rollout({ ...component("app", clock, 1_000, splits), budget: short });
  expect(late).toMatchObject({ outcome: "rolled-back", reached: [10] });
  expect(late.detail).toContain("monitoring deadline exceeded");
  expect(splits.at(-1)).toBe("app:app-v1@100");
  expect(short.spentMs).toBe(60_000);
});
