// A contained run's box (`src/sandbox/contained.ts`, standard `security.md` rule 13): the critical cases only. What a
// phase's unit may see and write, the dependencies it gets (never chowned or writable), and the way its commits come
// back (a bundle fetched into the runner's repository; anything not built on the base refused). The real unit is
// proven on a root host by the red-team suite (`test/redteam`); nothing here starts one.

import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BOX_LIB, type BoxConfig, boxDriverCommand, boxProperties, cloneAt, ownDir } from "./src/sandbox/box.ts";
import { boxesKind, dependencies, importWork, openForBox, takeBundle } from "./src/sandbox/contained.ts";
import { postlude } from "./src/sandbox/inner.ts";
import { realExec } from "./src/util.ts";

const dirs: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "kit-contained-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const gitEnv = {
  ...(process.env as Record<string, string>),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.test",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.test",
};
const git = (cwd: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", ...a], { cwd, env: gitEnv, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
};
const exec: typeof realExec = (cmd, o = {}) => realExec(cmd, { ...o, env: { ...gitEnv, ...o.env } });

/** A runner repository with one base commit. */
function repoWithBase(): { repo: string; base: string } {
  const repo = join(temp(), "main");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "app.ts"), "export const a = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  return { repo, base: git(repo, "rev-parse", "HEAD") };
}

describe("a contained phase's unit", () => {
  const c: BoxConfig = {
    relay: "/etc/kit/relay.json",
    drivers: "/k/core/autopilot/agent-hosts",
    binds: [],
    slice: "",
    memoryMax: "4G",
    tasksMax: 512,
    gateTasksMax: 4096,
    gateMemoryMax: "8G",
    tmpSize: "1G",
    secrets: [],
  };
  const base = {
    unit: "kit-box-acme-r1-1",
    state: "/var/lib/private/kit-sandbox/acme-r1-1",
    run: "/run/kit-sandbox/acme-r1-1",
    worktree: "/srv/wt/acme/r1",
    timeoutS: 600,
    programs: { bun: "/opt/bun" },
    outer: "",
  };
  test("its own writable copy at the worktree path, the dependency store read-only, no relay in a gate", () => {
    const store = "/srv/wt/acme/r1/node_modules/.bun:/srv/wt/acme/r1/node_modules/.bun";
    const p = boxProperties(c, {
      ...base,
      phase: { ro: [store], rw: [`${base.state}/out:/run/kit-sandbox/out`], relay: false, tasksMax: 4096 },
    });
    const rw = p.find((x) => x.startsWith("BindPaths=")) ?? "";
    const ro = p.find((x) => x.startsWith("BindReadOnlyPaths=")) ?? "";
    expect(rw).toBe(`BindPaths=${base.state}/repo:${base.worktree} ${base.state}/out:/run/kit-sandbox/out`);
    expect(rw).not.toContain("model.sock"); // a gate reaches nothing, not even the model
    expect(ro).toContain(store);
    expect(ro).not.toContain(`${base.state}/repo`);
    expect(ro).toContain(`${base.run}/hosts:/etc/hosts`);
    for (const must of ["DynamicUser=yes", "PrivateNetwork=yes", "TasksMax=4096", "CapabilityBoundingSet="])
      expect(p).toContain(must);
    const session = boxProperties(c, { ...base, phase: { ro: [], rw: [], relay: true } });
    expect(session.find((x) => x.startsWith("BindPaths="))).toContain("model.sock");
    expect(session.find((x) => x.startsWith("BindPaths="))).not.toContain("egress.sock"); // no hosts: no web
    const web = boxProperties(c, { ...base, phase: { ro: [], rw: [], relay: true, egress: true } });
    expect(web.find((x) => x.startsWith("BindPaths="))).toContain(
      `${base.run}/egress.sock:/run/kit-sandbox/egress.sock`,
    );
    expect(web).toContain("PrivateNetwork=yes"); // still its own namespace: the endpoint is the only way out
  });

  test("a folder bound read-only is opened for the box's uid (runner umask 077); links not followed, nothing writable", () => {
    const root = temp();
    const store = join(root, "node_modules", ".bun");
    mkdirSync(join(store, "pkg"), { recursive: true, mode: 0o700 });
    chmodSync(store, 0o700);
    writeFileSync(join(store, "pkg", "index.js"), "x", { mode: 0o600 });
    writeFileSync(join(store, "pkg", "cli"), "#!/bin/sh\n", { mode: 0o700 });
    const outside = join(root, "secret");
    writeFileSync(outside, "s", { mode: 0o600 });
    symlinkSync(outside, join(store, "pkg", "link"));
    openForBox(store);
    const mode = (p: string) => statSync(p).mode & 0o777;
    expect(mode(store)).toBe(0o755);
    expect(mode(join(store, "pkg"))).toBe(0o755);
    expect(mode(join(store, "pkg", "index.js"))).toBe(0o644);
    expect(mode(join(store, "pkg", "cli"))).toBe(0o755);
    expect(mode(outside)).toBe(0o600);
  });

  test("a driver named relative to the tree runs from the runner's copy in the box, never the session-edited tree", () => {
    // final review #12: KIT_AGENT_CONTAINED='bun kit/core/autopilot/agent-hosts/...' ran the tree's (editable) driver
    const cmd = "bun kit/core/autopilot/agent-hosts/claude-code/driver.ts --prompt-file {prompt_file}";
    expect(boxDriverCommand(cmd)).toBe(`bun ${BOX_LIB}/agent-hosts/claude-code/driver.ts --prompt-file {prompt_file}`);
    expect(boxDriverCommand("bun ./core/autopilot/agent-hosts/codex/driver.ts")).toBe(
      `bun ${BOX_LIB}/agent-hosts/codex/driver.ts`,
    );
    expect(boxDriverCommand("/opt/agent run")).toBe("/opt/agent run");
  });

  test("a hard-linked file (a package cache's) is never chmod-ed: a private readable copy replaces the link", () => {
    // final review #15: `chmod -R` on a hard-linked store opened the cache's (or any linked) file too
    const root = temp();
    const cache = join(root, "cache", "pkg.js");
    mkdirSync(dirname(cache), { recursive: true });
    writeFileSync(cache, "module", { mode: 0o600 });
    const store = join(root, "node_modules", ".bun");
    mkdirSync(store, { recursive: true, mode: 0o700 });
    linkSync(cache, join(store, "pkg.js"));
    openForBox(store);
    const st = statSync(join(store, "pkg.js"));
    expect(st.mode & 0o777).toBe(0o644);
    expect(st.nlink).toBe(1);
    expect(readFileSync(join(store, "pkg.js"), "utf8")).toBe("module");
    expect(statSync(cache).mode & 0o777).toBe(0o600); // the other name stays closed
    expect(readdirSync(store)).toEqual(["pkg.js"]);
  });

  test("dependencies: bun's store bound read-only, the rest of node_modules copied; a big real install read-only whole", () => {
    const wt = temp();
    for (const d of [
      "node_modules/.bun/x@1",
      "node_modules/.bin",
      "packages/web/node_modules",
      "kit/core/chat/node_modules",
    ])
      mkdirSync(join(wt, d), { recursive: true });
    symlinkSync(".bun/x@1", join(wt, "node_modules", "x"));
    // a workspace's folder of links (isolated install): copied; a real install over the size limit: read-only
    symlinkSync("../../../node_modules/.bun/x@1", join(wt, "packages/web/node_modules/x"));
    writeFileSync(join(wt, "kit/core/chat/node_modules/big.js"), Buffer.alloc(33 * 1024 * 1024));
    const d = dependencies(wt);
    expect(d.ro.sort()).toEqual(["kit/core/chat/node_modules", "node_modules/.bun"]);
    expect(d.copy.sort()).toEqual(["node_modules/.bin", "node_modules/x", "packages/web/node_modules/x"]);
  });
});

describe("work out of the box", () => {
  test("committed and left work comes back as one bundle the runner's repository takes", async () => {
    const { repo, base } = repoWithBase();
    const box = temp();
    const copy = join(box, "repo");
    await cloneAt(exec, repo, copy, { head: base, base, baseBranch: "main", timeoutS: 60 });
    expect(git(copy, "rev-parse", "refs/remotes/origin/main")).toBe(base);
    writeFileSync(join(copy, "fix.ts"), "export const b = 2;\n");
    git(copy, "add", "-A");
    git(copy, "commit", "-q", "-m", "fix");
    writeFileSync(join(copy, "left.ts"), "left over\n"); // never committed by the session
    const problem = postlude(
      { out: join(box, "out"), base, commit: { what: "all", message: "autopilot(bugfix): uncommitted work" } },
      copy,
      gitEnv,
    );
    expect(problem).toBe("");
    const tmp = temp();
    const bundle = takeBundle(box, tmp);
    expect(bundle).not.toBe("");
    const head = await importWork(exec, repo, bundle, base, base, "r1");
    expect(git(repo, "log", "--format=%s", `${base}..${head}`).split("\n")).toEqual([
      "autopilot(bugfix): uncommitted work",
      "fix",
    ]);
    expect(git(repo, "for-each-ref", "refs/kit-box")).toBe(""); // the quarantine ref is gone
  });

  test("a bundle that does not build on the base, or a linked out folder, is refused", async () => {
    const { repo, base } = repoWithBase();
    // an unrelated history (the session rewrote everything)
    const other = join(temp(), "other");
    mkdirSync(other);
    git(other, "init", "-q", "-b", "main");
    writeFileSync(join(other, "x"), "x\n");
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "other");
    const b = join(temp(), "w.bundle");
    git(other, "bundle", "create", "-q", b, "HEAD");
    await expect(importWork(exec, repo, b, base, base, "r2")).rejects.toThrow();
    expect(git(repo, "for-each-ref", "refs/kit-box")).toBe("");
    // the box made its out folder a link to a host file's folder: nothing is taken
    const box = temp();
    const elsewhere = temp();
    writeFileSync(join(elsewhere, "work.bundle"), "x");
    symlinkSync(elsewhere, join(box, "out"));
    expect(takeBundle(box, temp())).toBe("");
  });

  test("a link the tree committed where the runner writes (.autopilot, node_modules): the box is not set up", async () => {
    const { repo } = repoWithBase();
    const elsewhere = temp();
    symlinkSync(elsewhere, join(repo, ".autopilot"));
    symlinkSync(elsewhere, join(repo, "node_modules"));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "links");
    const head = git(repo, "rev-parse", "HEAD");
    const copy = join(temp(), "repo");
    await expect(cloneAt(exec, repo, copy, { head, timeoutS: 60 })).rejects.toThrow(/link or file at \.autopilot/);
    expect(() => ownDir(copy, "node_modules/.bun")).toThrow(/link or file at node_modules/);
    expect(readdirSync(elsewhere)).toEqual([]); // nothing was written through either link
  });

  test("which kinds the host boxes: listed ones or every one with *", () => {
    const dir = temp();
    const host = join(dir, "host.env");
    writeFileSync(host, "KIT_SANDBOX_KINDS=bugfix, feature\n");
    expect(boxesKind("bugfix", { KIT_HOST_ENV: host })).toBe(true);
    expect(boxesKind("growth", { KIT_HOST_ENV: host })).toBe(false);
    writeFileSync(host, "KIT_SANDBOX_KINDS=*\n");
    expect(boxesKind("growth", { KIT_HOST_ENV: host })).toBe(true);
    expect(boxesKind("bugfix", { KIT_HOST_ENV: join(dir, "none.env") })).toBe(false);
  });
});
