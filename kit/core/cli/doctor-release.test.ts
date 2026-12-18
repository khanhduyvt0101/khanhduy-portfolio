// `kit doctor release` (the release preflight) and the pre-push merge freeze: docs/standards/release-contract.md.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { baseRefs, blockingHolder, descendsFrom } from "./scripts/hook-release-freeze.ts";
import { pushRuns } from "./src/commands/doctor-checks.ts";
import { assigned, commandNeeds, onPath, releaseChecks } from "./src/commands/doctor-release.ts";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "kit-doctor-release-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const clean: Record<string, string | undefined> = { ...process.env };
for (const k of Object.keys(clean)) if (k.startsWith("GIT_")) delete clean[k];
const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync("git", a, { cwd, env: clean as NodeJS.ProcessEnv, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A repo with a bare origin; `identity` = local user.name/email. */
function repo(name: string, identity = true) {
  const origin = join(tmp, `${name}.git`);
  const dir = join(tmp, name);
  git(tmp, "init", "-q", "--bare", "-b", "main", origin);
  git(tmp, "init", "-q", "-b", "main", dir);
  if (identity)
    for (const [k, v] of [
      ["user.name", "t"],
      ["user.email", "t@t"],
    ])
      git(dir, "config", k ?? "", v ?? "");
  writeFileSync(join(dir, "app.txt"), "v1\n");
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "v1");
  git(dir, "remote", "add", "origin", origin);
  git(dir, "push", "-q", "origin", "main");
  return dir;
}

// A HOME without a global git identity, so only the repo's own config counts.
const home = join(tmp, "home");
mkdirSync(home, { recursive: true });
const env = (extra: Record<string, string | undefined> = {}) => ({
  ...clean,
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  KIT_AUTOPILOT_STATE: join(tmp, "state"),
  ...extra,
});
const ids = (f: { id: string; severity: string }[]) =>
  f
    .filter((x) => x.severity === "error")
    .map((x) => x.id)
    .sort();
const deployJob = (run: string, requires?: { env?: string[]; tools?: string[] }) => ({
  autopilot: {
    product: "demo",
    pr: { merge: "true" },
    jobs: [{ id: "ship", kind: "bugfix" as const, deploy: { run, requires } }],
  },
});

describe("kit doctor release", () => {
  test("a ready machine has no errors; the deploy line's tools and script are found", () => {
    const dir = repo("ready");
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "scripts", "release.sh"), "exit 0\n");
    const f = releaseChecks({
      root: dir,
      config: deployJob("bash scripts/release.sh"),
      product: "demo",
      job: "ship",
      offline: false,
      env: env(),
    });
    expect(ids(f)).toEqual([]);
  });

  test("env gaps are named: identity, tools, script, required env, HOME, origin access", () => {
    const dir = repo("gaps", false);
    const config = deployJob("FOO=1 bash scripts/missing.sh && no-such-tool-xyz deploy", {
      env: ["KIT_TEST_RELEASE_TOKEN"],
    });
    const f = releaseChecks({ root: dir, config, product: "demo", job: "ship", offline: true, env: env() });
    expect(ids(f)).toEqual([
      "release-env",
      "release-git-identity",
      "release-git-identity",
      "release-script",
      "release-tools",
    ]);
    expect(f.find((x) => x.id === "release-tools")?.message).toContain("no-such-tool-xyz");
    expect(JSON.stringify(f)).not.toContain("KIT_TEST_RELEASE_TOKEN=");
    const noHome = releaseChecks({
      root: dir,
      config,
      product: "demo",
      offline: true,
      env: env({ HOME: join(tmp, "nope") }),
    });
    expect(ids(noHome)).toContain("release-home");
    git(dir, "remote", "set-url", "origin", join(tmp, "gone.git"));
    const remote = releaseChecks({
      root: repo("remote"),
      config: deployJob("true"),
      product: "demo",
      offline: false,
      env: env(),
    });
    expect(ids(remote)).toEqual([]);
    const lost = releaseChecks({ root: dir, config: deployJob("true"), product: "demo", offline: false, env: env() });
    expect(ids(lost)).toContain("release-origin");
  });

  test("PR login is checked for the origin's forge: gh for GitHub, kit forge auth for Forgejo", () => {
    const dir = repo("forge");
    const bin = join(tmp, "forge-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "gh"), 0o755);
    // no network: `.invalid` hosts never resolve; `forge.kind` names the driver a real github.com origin would pick
    const check = (origin: string, extra: Record<string, string> = {}, kind?: "github") => {
      git(dir, "remote", "set-url", "origin", origin);
      const config = { autopilot: { product: "demo", jobs: [] }, ...(kind ? { forge: { kind } } : {}) };
      return releaseChecks({ root: dir, config, product: "demo", offline: false, env: env(extra) }).filter(
        (x) => x.id.startsWith("release-gh") || x.id.startsWith("release-forge"),
      );
    };
    const gh = check("https://github.invalid/acme/app.git", { PATH: `${bin}:${process.env.PATH}` }, "github");
    expect(gh.map((x) => [x.id, x.message])).toEqual([
      ["release-gh", "gh has no login for this user (gh auth status)"],
    ]);
    const fj = check("https://forge.invalid/acme/app.git", { GIT_CONFIG_GLOBAL: "/dev/null" });
    expect(fj.map((x) => x.id)).toEqual(["release-forge"]);
    expect(fj[0]?.message).toContain("no-token");
    // a product's own PR commands without gh or kit forge: nothing to check
    const own = {
      forge: { kind: "github" as const },
      autopilot: { product: "demo", jobs: [], pr: { open: "acme-pr open", merge: "acme-pr merge" } },
    };
    git(dir, "remote", "set-url", "origin", "https://github.invalid/acme/app.git");
    const none = releaseChecks({
      root: dir,
      config: own,
      product: "demo",
      offline: false,
      env: env({ PATH: `${bin}:${process.env.PATH}` }),
    });
    expect(none.filter((x) => x.id.startsWith("release-gh") || x.id.startsWith("release-forge"))).toEqual([]);
  });

  test("from-main-checkout: the release checkout must be on main, clean and not ahead", () => {
    const dir = repo("main");
    const config = deployJob("bash kit/core/autopilot/scripts/from-main-checkout.sh bun run deploy:prod");
    const check = () =>
      releaseChecks({ root: dir, config, product: "demo", offline: true, env: env() }).filter(
        (x) => x.id === "release-main-checkout",
      );
    expect(check()).toEqual([]);
    writeFileSync(join(dir, "app.txt"), "dirty\n");
    expect(check()[0]?.message).toContain("uncommitted changes");
    git(dir, "checkout", "-q", "--", "app.txt");
    git(dir, "commit", "-q", "--allow-empty", "-m", "local");
    expect(check()[0]?.message).toContain("1 local commit");
  });

  test("commandNeeds reads tools and scripts off a deploy line", () => {
    expect(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command line, not a template
      commandNeeds('KIT_RELEASE_LOCK="${X:-}" bash kit/core/autopilot/scripts/from-main-checkout.sh bash scripts/r.sh'),
    ).toEqual({
      tools: ["bash"],
      scripts: ["kit/core/autopilot/scripts/from-main-checkout.sh"],
    });
    expect(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command line, not a template
      commandNeeds('acme-ship release --pr "${KIT_PR_URL##*/}" --detach && acme-ship wait --timeout 5100').tools,
    ).toEqual(["acme-ship"]);
    expect(commandNeeds("timeout 600 bun run deploy:prod | tee log").tools).toEqual(["bun", "tee"]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command line, not a template
    const line = 'KIT_MAIN_CHECKOUT="${IM_MAIN:-/srv/im}" KIT_MAIN_BRANCH=trunk bash x.sh';
    expect(assigned(line, ["KIT_MAIN_CHECKOUT", "KIT_MAIN_BRANCH"], {})).toEqual({
      KIT_MAIN_CHECKOUT: "/srv/im",
      KIT_MAIN_BRANCH: "trunk",
    });
    expect(assigned(line, ["KIT_MAIN_CHECKOUT"], { IM_MAIN: "/srv/other" })).toEqual({
      KIT_MAIN_CHECKOUT: "/srv/other",
    });
    expect(onPath("sh")).not.toBeNull();
    expect(onPath("no-such-tool-xyz")).toBeNull();
  });
});

describe("pre-push merge freeze", () => {
  test("only pushes to the base branch count", () => {
    const z = "0".repeat(40);
    const stdin = `refs/heads/fix ${z} refs/heads/fix ${z}\nrefs/heads/main ${z} refs/heads/main ${z}\nrefs/tags/v1 ${z} refs/tags/v1 ${z}\n`;
    expect(baseRefs(stdin, "main")).toEqual(["refs/heads/main"]);
    expect(baseRefs(`HEAD ${z} refs/heads/feature ${z}\n`, "main")).toEqual([]);
  });

  test("a live release holder blocks everyone but itself and its children", async () => {
    const state = join(tmp, "freeze");
    mkdirSync(join(state, "locks"), { recursive: true });
    const sleeper = Bun.spawn(["sleep", "30"]);
    try {
      writeFileSync(join(state, "locks", "demo._release.pid"), `${sleeper.pid} ${Date.now()}`);
      expect(blockingHolder({ stateDir: state, product: "demo", self: process.pid })?.pid).toBe(sleeper.pid);
      expect(blockingHolder({ stateDir: state, product: "other", self: process.pid })).toBeNull();
      expect(
        blockingHolder({ stateDir: state, product: "demo", self: process.pid, envHolder: String(sleeper.pid) }),
      ).toBeNull();
      // a child of the release (its own git push) passes
      const parent = (p: number) => (p === 4242 ? sleeper.pid : null);
      expect(descendsFrom(4242, sleeper.pid, parent)).toBe(true);
      expect(blockingHolder({ stateDir: state, product: "demo", self: 4242, parent })).toBeNull();
      sleeper.kill();
      await sleeper.exited;
      expect(blockingHolder({ stateDir: state, product: "demo", self: process.pid })).toBeNull();
    } finally {
      sleeper.kill();
    }
  });

  test("the kit preset runs the freeze; a lefthook.yml that does not extend it is seen without it", () => {
    const dir = join(tmp, "hooks");
    mkdirSync(join(dir, "kit/core/config"), { recursive: true });
    cpSync(
      join(import.meta.dir, "../../core/config/lefthook.base.yml"),
      join(dir, "kit/core/config/lefthook.base.yml"),
    );
    writeFileSync(join(dir, "lefthook.yml"), "extends:\n  - kit/core/config/lefthook.base.yml\n");
    expect(pushRuns(dir).some((r) => r.includes("hook-release-freeze.ts"))).toBe(true);
    writeFileSync(join(dir, "lefthook.yml"), "pre-push:\n  commands:\n    gate:\n      run: bun run gate:fast\n");
    expect(pushRuns(dir)).toEqual(["bun run gate:fast"]);
  });
});
