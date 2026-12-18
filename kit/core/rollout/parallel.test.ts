import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedUnits, gitChangedFiles, type RolloutOptions, rolloutParallel, type Split } from "./src/index.ts";

const units = (deployed: Record<string, string | undefined>) => [
  { name: "api", paths: ["packages/server"], deployed: deployed.api },
  { name: "web", paths: ["packages/website/"], deployed: deployed.web },
];

test("changedUnits: only the unit whose inputs changed since its own deployed release is deployed", () => {
  const diffs: Record<string, string[] | null> = {
    a1: ["packages/website/CLAIMS.md"],
    old: ["packages/server/lib/x.ts", "packages/website/app/a.tsx"],
  };
  const plan = changedUnits({ units: units({ api: "a1", web: "a1" }), diff: (base) => diffs[base] ?? null });
  expect(plan.map((u) => [u.name, u.changed])).toEqual([
    ["api", false],
    ["web", true],
  ]);
  expect(plan[1]?.files).toEqual(["packages/website/CLAIMS.md"]);
  // The API skipped by an earlier partial release is compared from its own older release.
  const lagging = changedUnits({ units: units({ api: "old", web: "a1" }), diff: (base) => diffs[base] ?? null });
  expect(lagging.map((u) => u.changed)).toEqual([true, true]);
  // A prefix matches whole path segments only.
  const sibling = changedUnits({ units: units({ api: "s", web: "s" }), diff: () => ["packages/server-tools/a.ts"] });
  expect(sibling.map((u) => u.changed)).toEqual([false, false]);
  // Ignored paths (tests, deploy scripts) never deploy a unit.
  const tests = changedUnits({
    units: units({ api: "t", web: "t" }),
    ignore: ["packages/website/test"],
    diff: () => ["packages/website/test/a.test.ts"],
  });
  expect(tests.map((u) => u.changed)).toEqual([false, false]);
});

test("changedUnits: shared inputs, --all and every unknown base deploy the unit", () => {
  const shared = changedUnits({
    units: units({ api: "a", web: "a" }),
    shared: ["bun.lock", "packages/util"],
    diff: () => ["bun.lock"],
  });
  expect(shared.every((u) => u.changed && u.reason.startsWith("shared input changed (bun.lock)"))).toBe(true);
  const all = changedUnits({ units: units({ api: "a", web: "a" }), all: true, diff: () => [] });
  expect(all.every((u) => u.changed)).toBe(true);
  const unknown = changedUnits({ units: units({ api: undefined, web: "gone" }), diff: () => null });
  expect(unknown.map((u) => u.changed)).toEqual([true, true]);
  expect(unknown[0]?.reason).toContain("unknown");
  expect(unknown[1]?.reason).toContain("not a known ancestor");
});

test("changedUnits: a root bun.lock/package.json change deploys only units whose dependency closure moved", () => {
  // bun.lock text format (trailing commas); api reads @acme/util -> left-pad; web reads react
  const lock = (leftPad: string, extra = "", trusted = "") => `{
  "lockfileVersion": 1,${trusted}
  "workspaces": {
    "": { "name": "acme", },
    "packages/server": { "name": "@acme/server", "dependencies": { "@acme/util": "workspace:*", }, },
    "packages/util": { "name": "@acme/util", "dependencies": { "left-pad": "^1", }, },
    "packages/website": { "name": "@acme/website", "devDependencies": { "react": "^19", }, },${extra}
  },
  "packages": {
    "left-pad": ["left-pad@${leftPad}", "", {}, "sha"],
    "react": ["react@19.0.0", "", { "dependencies": { "scheduler": "^1", }, }, "sha"],
    "scheduler": ["scheduler@1.0.0", "", {}, "sha"],
  },
}`;
  const manifest = (ws: string[], extra = "") =>
    JSON.stringify({ name: "acme", workspaces: ws, ...(extra ? { overrides: { x: extra } } : {}) });
  const files: Record<string, Record<string, string>> = {
    a: { "bun.lock": lock("1.0.0"), "package.json": manifest(["packages/*"]) },
    // a new workspace package nobody depends on (a Kit sync adding kit/core/security)
    b: {
      "bun.lock": lock("1.0.0", '\n    "kit/core/security": { "name": "@kit/security", "version": "0.1.0", },'),
      "package.json": manifest(["packages/*", "kit/core/security"]).replace(/}$/, ', "trustedDependencies": []}'),
    },
    // left-pad moved: api (via @acme/util) changes, web does not
    c: { "bun.lock": lock("1.0.1"), "package.json": manifest(["packages/*"]) },
    // an override in the root manifest: every unit
    d: { "bun.lock": lock("1.0.0"), "package.json": manifest(["packages/*"], "1") },
  };
  const plan = (head: string, changed: string[]) =>
    changedUnits({
      units: [
        { name: "api", paths: ["packages/server"], deployed: "a", packages: ["packages/server"] },
        { name: "web", paths: ["packages/website"], deployed: "a", packages: ["packages/website"] },
      ],
      shared: ["bun.lock", "package.json", "packages/util"],
      head,
      diff: () => changed,
      show: (rev, file) => files[rev]?.[file] ?? null,
    }).map((u) => u.changed);
  expect(plan("b", ["bun.lock", "package.json"])).toEqual([false, false]);
  expect(plan("c", ["bun.lock"])).toEqual([true, false]);
  expect(plan("d", ["package.json"])).toEqual([true, true]);
  // an unreadable lockfile stays a shared change
  expect(
    changedUnits({
      units: [{ name: "web", paths: ["packages/website"], deployed: "a", packages: ["packages/website"] }],
      shared: ["bun.lock"],
      diff: () => ["bun.lock"],
      show: () => "{ not json",
    })[0]?.changed,
  ).toBe(true);
});

test("gitChangedFiles: files since an ancestor; null for a non-ancestor or unknown sha", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-changes-"));
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
      cwd: dir,
      encoding: "utf8",
    }).stdout.trim();
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "1");
    git("add", ".");
    git("commit", "-qm", "one");
    const first = git("rev-parse", "--short", "HEAD");
    writeFileSync(join(dir, "b.txt"), "2");
    git("add", ".");
    git("commit", "-qm", "two");
    const second = git("rev-parse", "HEAD");
    expect(gitChangedFiles(first, "HEAD", dir)).toEqual(["b.txt"]);
    expect(gitChangedFiles(second, first, dir)).toBeNull();
    expect(gitChangedFiles("0000000", "HEAD", dir)).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** One fake unit with its own clock; `sleep` yields a macrotask so concurrent units interleave. */
function unit(name: string, healthy: () => boolean, upload: () => Promise<string> = async () => "v2") {
  const splits: Split[][] = [];
  let clock = 0;
  const options: RolloutOptions = {
    name,
    release: "abc123",
    driver: {
      current: () => "v1",
      upload,
      split: (parts) => {
        splits.push(parts);
        return true;
      },
    },
    health: async () => ({ ok: healthy(), detail: healthy() ? "ok" : "status 503" }),
    observeMs: 30_000,
    pollMs: 15_000,
    waitMs: 4_000,
    log: () => {},
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
  return { splits, options };
}

test("rolloutParallel: all healthy units are promoted", async () => {
  const a = unit("api", () => true);
  const b = unit("web", () => true);
  const result = await rolloutParallel([a.options, b.options], { log: () => {} });
  expect(result.ok).toBe(true);
  expect(result.results.map((r) => r.result.outcome)).toEqual(["deployed", "deployed"]);
  expect(a.splits.at(-1)).toEqual([{ id: "v2", percentage: 100 }]);
});

test("rolloutParallel: a failing unit stops the canary of the other one, which rolls back itself", async () => {
  const a = unit("api", () => true);
  const b = unit("web", () => false);
  const result = await rolloutParallel([a.options, b.options], { log: () => {} });
  expect(result.ok).toBe(false);
  expect(result.failure).toStartWith("web rolled-back");
  expect(result.results.map((r) => r.result.outcome)).toEqual(["rolled-back", "rolled-back"]);
  expect(result.results[0]?.result.detail).toContain("stopped: web rolled-back");
  expect(a.splits.some((parts) => parts.some((p) => p.id === "v2" && p.percentage === 100))).toBe(false);
  expect(a.splits.at(-1)).toEqual([{ id: "v1", percentage: 100 }]);
});

test("rolloutParallel: a unit already promoted goes back to its previous version when another fails", async () => {
  let promoted: () => void = () => {};
  const apiDone = new Promise<void>((resolve) => {
    promoted = resolve;
  });
  const a = unit("api", () => true);
  const split = a.options.driver.split;
  a.options.driver.split = (parts, message) => {
    if (parts.length === 1 && parts[0]?.id === "v2") promoted();
    return split(parts, message);
  };
  const b = unit(
    "web",
    () => false,
    async () => {
      await apiDone;
      return "v2";
    },
  );
  const lines: string[] = [];
  const result = await rolloutParallel([a.options, b.options], { log: (l) => lines.push(l) });
  expect(result.ok).toBe(false);
  expect(result.results[0]).toMatchObject({ name: "api", reverted: "ok", result: { outcome: "deployed" } });
  expect(a.splits.at(-1)).toEqual([{ id: "v1", percentage: 100 }]);
  expect(lines.join("\n")).toContain("api: another unit failed");
});

test("rolloutParallel promoteAfter: the website's 100% waits for the API's; a failed API keeps it off 100%", async () => {
  const order: string[] = [];
  const record = (u: ReturnType<typeof unit>, name: string) => {
    const split = u.options.driver.split;
    u.options.driver.split = (parts, message) => {
      if (parts.length === 1 && parts[0]?.percentage === 100) order.push(`${name}:${parts[0].id}`);
      return split(parts, message);
    };
  };
  const a = unit("api", () => true);
  a.options.observeMs = 60_000; // the API observes longer than the website
  const b = unit("web", () => true);
  record(a, "api");
  record(b, "web");
  const ok = await rolloutParallel([a.options, b.options], { log: () => {}, promoteAfter: { web: ["api"] } });
  expect(ok.ok).toBe(true);
  expect(order).toEqual(["api:v2", "web:v2"]);

  order.length = 0;
  const failing = unit("api", () => false);
  const c = unit("web", () => true);
  record(failing, "api");
  record(c, "web");
  const bad = await rolloutParallel([failing.options, c.options], { log: () => {}, promoteAfter: { web: ["api"] } });
  expect(bad.ok).toBe(false);
  expect(order).toEqual(["api:v1", "web:v1"]);
  expect(c.splits.some((parts) => parts.some((p) => p.id === "v2" && p.percentage === 100))).toBe(false);
  await expect(
    rolloutParallel([a.options, b.options], { promoteAfter: { web: ["api"], api: ["web"] } }),
  ).rejects.toThrow("cycle");
});

test("rolloutParallel refuses a shared monitor budget", async () => {
  const a = unit("api", () => true);
  await expect(rolloutParallel([{ ...a.options, budget: { totalMs: 1, spentMs: 0 } }])).rejects.toThrow("budget");
});
