// `kit doctor` forge check (docs/standards/forge.md) and the drivers' branch protection read.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Finding } from "./src/commands/doctor.ts";
import { checkForge } from "./src/commands/doctor-forge.ts";
import { type Fetch, ForgejoDriver } from "./src/forge/forgejo.ts";
import { GitHubDriver } from "./src/forge/github.ts";
import { type BranchProtection, type Driver, ForgeError, type ForgeRepo } from "./src/forge/index.ts";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "kit-doctor-forge-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function repo(name: string, origin?: string) {
  const dir = join(tmp, name);
  const g = (...a: string[]) => spawnSync("git", a, { cwd: dir, encoding: "utf8" });
  spawnSync("git", ["init", "-q", "-b", "main", dir]);
  if (origin) g("remote", "add", "origin", origin);
  return dir;
}

const FJ: ForgeRepo = { kind: "forgejo", base: "https://git.acme.test", owner: "acme", name: "app" };

/** A driver stand-in answering repo info and protection; counts calls. */
function fake(p: BranchProtection | ForgeError, info: ForgeError | null = null) {
  const calls: string[] = [];
  const d = {
    repo: FJ,
    async repoInfo() {
      calls.push("info");
      if (info) throw info;
      return {
        kind: "forgejo",
        url: "",
        owner: "acme",
        name: "app",
        defaultBranch: "trunk",
        private: true,
        canPush: true,
      };
    },
    async branchProtection(branch: string) {
      calls.push(`protection ${branch}`);
      if (p instanceof ForgeError) throw p;
      return p;
    },
  } as unknown as Driver;
  return { open: async () => d, calls };
}

const warns = (f: Finding[]) => f.filter((x) => x.severity === "warn").map((x) => `${x.id}: ${x.message}`);

describe("kit doctor forge check", () => {
  const dir = repo("app", "https://git.acme.test/acme/app.git");

  test("protection requiring kit/gate-full on the default branch: no warning", async () => {
    const f: Finding[] = [];
    const { open, calls } = fake({ branch: "trunk", protected: true, requiredContexts: ["kit/gate-full"] });
    await checkForge(dir, {}, f, { offline: false, open });
    expect(warns(f)).toEqual([]);
    expect(calls).toEqual(["info", "protection trunk"]);
    expect(f.find((x) => x.id === "forge")?.severity).toBe("info");
  });

  test("unprotected or missing the gate status: one warning each, naming the standard", async () => {
    let f: Finding[] = [];
    await checkForge(dir, {}, f, {
      offline: false,
      ...fake({ branch: "trunk", protected: false, requiredContexts: [] }),
    });
    expect(warns(f)).toEqual([
      "forge-protection: https://git.acme.test/acme/app: trunk has no branch protection; require status kit/gate-full (docs/standards/forge.md rule 3)",
    ]);
    f = [];
    const other = fake({ branch: "trunk", protected: true, requiredContexts: ["Validate"] });
    await checkForge(dir, {}, f, { offline: false, open: other.open });
    expect(warns(f)[0]).toContain("does not require kit/gate-full (requires: Validate)");
    f = [];
    await checkForge(dir, { forge: { requiredStatus: "Validate" } }, f, { offline: false, open: other.open });
    expect(warns(f)).toEqual([]);
    f = [];
    const off = fake({ branch: "trunk", protected: false, requiredContexts: [] });
    await checkForge(dir, { forge: { requiredStatus: false } }, f, { offline: false, open: off.open });
    expect(warns(f)).toEqual([]);
    expect(off.calls).toEqual(["info"]);
  });

  test("forge unreachable or login refused: a warning, never an error; no token in the text", async () => {
    const f: Finding[] = [];
    const down = fake(
      { branch: "main", protected: true, requiredContexts: [] },
      new ForgeError("auth-failed", "GET /repos/acme/app: HTTP 401 token=abc123secret"),
    );
    await checkForge(dir, {}, f, { offline: false, open: down.open });
    expect(f.map((x) => [x.id, x.severity])).toEqual([["forge-unreachable", "warn"]]);
    expect(JSON.stringify(f)).not.toContain("abc123secret");
    const g: Finding[] = [];
    await checkForge(dir, {}, g, { offline: false, ...fake(new ForgeError("auth-failed", "HTTP 403")) });
    expect(warns(g)[0]).toStartWith("forge-protection: https://git.acme.test/acme/app: cannot read the protection");
  });

  test("skipped offline, without an origin, or with a local-path origin", async () => {
    for (const [d, offline] of [
      [dir, true],
      [repo("none"), false],
      [repo("local", join(tmp, "bare.git")), false],
    ] as const) {
      const f: Finding[] = [];
      const { open, calls } = fake({ branch: "main", protected: false, requiredContexts: [] });
      await checkForge(d, {}, f, { offline, open });
      expect([f, calls]).toEqual([[], []]);
    }
  });
});

describe("drivers: branch protection with a read token", () => {
  test("forgejo reads GET /branches/<b> (the protection list needs repo admin)", async () => {
    const seen: string[] = [];
    const fetchFn: Fetch = async (url) => {
      seen.push(url.replace(`${FJ.base}/api/v1`, ""));
      const on = url.endsWith("/branches/main");
      return new Response(
        JSON.stringify({
          name: "x",
          protected: on,
          enable_status_check: true,
          status_check_contexts: ["kit/gate-full"],
        }),
      );
    };
    const d = new ForgejoDriver(FJ, "tok", fetchFn);
    expect(await d.branchProtection("main")).toEqual({
      branch: "main",
      protected: true,
      requiredContexts: ["kit/gate-full"],
    });
    expect((await d.branchProtection("dev")).requiredContexts).toEqual([]);
    expect(seen).toEqual(["/repos/acme/app/branches/main", "/repos/acme/app/branches/dev"]);
  });

  test("github reads gh api repos/<slug>/branches/<b>: contexts and checks", async () => {
    const seen: string[][] = [];
    const run = (args: string[]) => {
      seen.push(args);
      return {
        code: 0,
        stdout: JSON.stringify({
          protected: true,
          protection: { required_status_checks: { contexts: ["kit/gate-full"], checks: [{ context: "ci" }] } },
        }),
        stderr: "",
      };
    };
    const d = new GitHubDriver({ kind: "github", base: "https://github.com", owner: "acme", name: "app" }, run);
    expect((await d.branchProtection("main")).requiredContexts).toEqual(["kit/gate-full", "ci"]);
    expect(seen[0]).toEqual(["api", "repos/acme/app/branches/main"]);
  });
});
