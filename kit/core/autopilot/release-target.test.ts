import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, releaseTarget } from "./src/ledger.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), "kit-target-"));
  dirs.push(d);
  return d;
};
const sha = (c: string) => c.repeat(40);
const WEB = "bash kit/core/autopilot/scripts/from-main-checkout.sh bun run deploy:prod";
const APP = "bash scripts/app-release.sh";

test("releaseTarget: own command trimmed, pack release by platforms", () => {
  expect(releaseTarget({ run: `  ${WEB}\n` })).toBe(WEB);
  expect(releaseTarget(true)).toBe("gate deploy");
  expect(releaseTarget({ platforms: ["web", "api"] })).toBe("gate deploy --platform api,web");
  expect(releaseTarget(undefined)).toBe("gate deploy");
});

test("each release path diffs from its own last release, not from a newer app release", () => {
  const l = Ledger.open(fresh());
  const released = (run: string, commit: string, target: string, at: number) =>
    l.recordReleased({ run_id: run, product: "acme", job: "j", commit_sha: commit, host: "h", target }, at);
  released("web1", sha("a"), WEB, 1000);
  // the app release ships a later commit; server changes merged between a and b are not live
  released("app1", sha("b"), APP, 2000);
  expect(l.lastDeployed("acme", WEB)).toBe(sha("a"));
  expect(l.lastDeployed("acme", ` ${WEB} `)).toBe(sha("a"));
  expect(l.lastDeployed("acme", APP)).toBe(sha("b"));
  // without a target: the product-wide newest (old callers)
  expect(l.lastDeployed("acme")).toBe(sha("b"));
  // a kit release journal row of the web path counts for the web path only once closed as released
  l.openRelease({
    run_id: "web2",
    product: "acme",
    job: "release",
    commit_sha: sha("c"),
    level: "T2",
    command: WEB,
    host: "h",
    pid: 1,
    opened_at: 3000,
    target: WEB,
  });
  expect(l.lastDeployed("acme", WEB)).toBe(sha("a"));
  l.closeRelease("web2", "closed", { exit_code: 0, outcome: "released", detail: "" }, 3000);
  expect([l.lastDeployed("acme", WEB), l.lastDeployed("acme", APP)]).toEqual([sha("c"), sha("b")]);
  // a path with no release yet never borrows another path's commit
  expect(l.lastDeployed("acme", "gate deploy")).toBeNull();
  l.close();
});

test("rows from before targets: T2 journal rows take their command, runner rows stay the fallback", () => {
  const dir = fresh();
  const old = new Database(join(dir, "ledger.db"));
  old.exec(`create table releases (
    run_id text primary key, product text not null, job text not null, commit_sha text not null, level text not null,
    command text not null, host text not null, pid integer not null, cmd_pid integer, state text not null,
    opened_at integer not null, closed_at integer, exit_code integer, outcome text not null default '',
    detail text not null default '', result text not null default '')`);
  const row = old.query(
    `insert into releases (run_id, product, job, commit_sha, level, command, host, pid, state, opened_at, closed_at,
     outcome) values (?, 'acme', 'j', ?, ?, ?, 'h', 1, 'closed', ?, ?, 'released')`,
  );
  row.run("runner1", sha("a"), "runner", "", 1000, 1000);
  row.run("app1", sha("b"), "T2", `${APP} `, 2000, 2000);
  old.close();
  const l = Ledger.open(dir);
  expect(l.getRelease("app1")?.target).toBe(APP);
  expect(l.getRelease("runner1")?.target).toBe("");
  // the web path has no row of its own yet: the pre-target runner row, never the app release's commit
  expect(l.lastDeployed("acme", WEB)).toBe(sha("a"));
  expect(l.lastDeployed("acme", APP)).toBe(sha("b"));
  l.close();
  // opening again is a no-op
  const again = Ledger.open(dir);
  expect(again.lastDeployed("acme", WEB)).toBe(sha("a"));
  again.close();
});
