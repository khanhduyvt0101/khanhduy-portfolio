// A contained run's box (`src/sandbox/contained.ts`, standard `security.md` rule 13): the critical cases only. What a
// phase's unit may see and write, the dependencies it gets (never chowned or writable), and the way its commits come
// back (a bundle fetched into the runner's repository; anything not built on the base refused). The real unit is
// proven on a root host by the red-team suite (`test/redteam`); nothing here starts one.

import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  lstatSync,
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
import {
  boxesKind,
  cacheBinds,
  dependencies,
  importWork,
  openForBox,
  phaseEnv,
  takeBundle,
  WRITABLE_CACHES,
} from "./src/sandbox/contained.ts";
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

  test("only the session phase gets the model relay's env: a gate or rebase has no model URL, key or relay name", () => {
    // tests in a boxed gate aimed their mock providers at the relay (AI SDKs read *_BASE_URL/*_API_KEY from env)
    const d = temp();
    const relay = join(d, "relay.json");
    writeFileSync(
      relay,
      JSON.stringify({
        upstream: "https://api.acme.test",
        headers: { "x-api-key": "k" },
        env: { ACME_TOKEN: "kit-relay" },
      }),
      { mode: 0o600 },
    );
    chmodSync(relay, 0o600);
    const cfg = { relay, gateEnv: { TOOL_HOME: "/opt/tool" }, secrets: [] };
    const given = { KIT_RUN_ID: "r1", ANTHROPIC_API_KEY: "sk-real", OPENAI_BASE_URL: "https://x" };
    const model = /^(KIT_MODEL_|ANTHROPIC_|OPENAI_|ACME_TOKEN$)/;
    for (const kind of ["gate", "rebase"] as const) {
      const env = phaseEnv(cfg, kind, given, { bun: "/opt/bun" });
      expect(Object.keys(env).filter((k) => model.test(k))).toEqual([]);
      expect(env.KIT_RUN_ID).toBe("r1");
    }
    expect(phaseEnv(cfg, "gate", given, {}).KIT_GATE_SANDBOX).toBe("1");
    expect(phaseEnv(cfg, "gate", given, {}).TOOL_HOME).toBe("/opt/tool");
    const session = phaseEnv(cfg, "session", given, {});
    expect(session.ANTHROPIC_BASE_URL).toBe(session.KIT_MODEL_URL);
    expect(session.ANTHROPIC_API_KEY).toBe("kit-relay"); // a placeholder, never the runner's value
    expect(session.OPENAI_BASE_URL).toBe(`${session.KIT_MODEL_URL}/v1`);
    expect(session.ACME_TOKEN).toBe("kit-relay");
    expect(session.TOOL_HOME).toBeUndefined();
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

  test("a hard-linked bin target another install closed after the first phase is opened again for the next one", () => {
    // HUB-RED-1221: a `bun install` under umask 077 elsewhere set the cache's vitest.mjs to 0700 between a run's
    // session and its gate; the gate box got "Permission denied" and the run reported a red base
    const root = temp();
    const cache = join(root, "cache", "vitest.mjs");
    mkdirSync(dirname(cache), { recursive: true });
    writeFileSync(cache, "#!/usr/bin/env node\n", { mode: 0o755 });
    const store = join(root, "node_modules", ".bun");
    mkdirSync(store, { recursive: true });
    linkSync(cache, join(store, "vitest.mjs"));
    const done = new Set<string>();
    openForBox(store, done);
    expect(statSync(join(store, "vitest.mjs")).nlink).toBe(2); // open already: left linked
    chmodSync(cache, 0o700); // the other install, between two phases
    openForBox(store, done);
    const st = statSync(join(store, "vitest.mjs"));
    expect(st.mode & 0o777).toBe(0o755);
    expect(st.nlink).toBe(1);
    expect(statSync(cache).mode & 0o777).toBe(0o700); // the other name is never chmod-ed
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

  test("a read-only whole node_modules gets the box's own writable tool caches; links and a filled .cache are left alone", () => {
    const wt = temp();
    const state = temp();
    mkdirSync(join(wt, "node_modules", "vite"), { recursive: true });
    mkdirSync(join(wt, "packages/web/node_modules/.bun"), { recursive: true });
    // a link named like a cache must never become a mount point that leads elsewhere
    symlinkSync("/etc", join(wt, "node_modules", ".vite-temp"));
    // a filled vitest cache (the host's own gates) is covered; a filled `.cache` (downloaded browsers) stays visible
    mkdirSync(join(wt, "node_modules", ".vitest-cache"));
    writeFileSync(join(wt, "node_modules", ".vitest-cache", "_metadata.json"), "{}");
    mkdirSync(join(wt, "node_modules", ".cache"));
    writeFileSync(join(wt, "node_modules", ".cache", "browser"), "x");
    const binds = cacheBinds(wt, ["node_modules", "packages/web/node_modules/.bun"], state);
    const names = WRITABLE_CACHES.filter((n) => n !== ".cache" && n !== ".vite-temp");
    expect(binds).toEqual(names.map((n) => `${join(state, "caches", `0${n}`)}:${join(wt, "node_modules", n)}`));
    for (const n of names) expect(statSync(join(wt, "node_modules", n)).isDirectory()).toBe(true);
    expect(lstatSync(join(wt, "node_modules", ".vite-temp")).isSymbolicLink()).toBe(true);
    // bun's store sits in a copied (writable) folder: no cache binds there
    expect(binds.some((b) => b.includes("packages/web"))).toBe(false);
  });

  test("Nitro scratch is host opt-in and never uses an existing symlink as a mount point", () => {
    const wt = temp();
    const state = temp();
    const deps = ["node_modules", "packages/web/node_modules"];
    for (const dir of deps) mkdirSync(join(wt, dir), { recursive: true });
    const dst = join(wt, "node_modules/.nitro");
    const link = join(wt, "packages/web/node_modules/.nitro");
    symlinkSync(dst, link);
    const nitro = (binds: string[]) => binds.filter((bind) => bind.endsWith("/.nitro"));

    expect(nitro(cacheBinds(wt, deps, state))).toEqual([]);
    expect(lstatSync(dst, { throwIfNoEntry: false })).toBeUndefined();
    const src = join(state, "caches/0.nitro");
    expect(nitro(cacheBinds(wt, deps, state, true))).toEqual([`${src}:${dst}`]);
    expect(statSync(dst).isDirectory()).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    writeFileSync(join(src, "scratch.mjs"), "export {};");
    expect(readdirSync(dst)).toEqual([]);
  });
});

describe("work out of the box", () => {
  test("left work is committed without .autopilot, also when the product's .gitignore lists .autopilot", async () => {
    const { repo, base } = repoWithBase();
    const box = temp();
    const copy = join(box, "repo");
    await cloneAt(exec, repo, copy, { head: base, base, baseBranch: "main", timeoutS: 60 });
    writeFileSync(join(copy, ".gitignore"), ".autopilot/\n");
    git(copy, "add", "-A");
    git(copy, "commit", "-q", "-m", "ignore");
    mkdirSync(join(copy, ".autopilot"), { recursive: true });
    writeFileSync(join(copy, ".autopilot", "result.json"), "{}\n");
    writeFileSync(join(copy, "left.ts"), "left over\n");
    const problem = postlude(
      { out: join(box, "out"), base, commit: { what: "all", message: "autopilot(bugfix): uncommitted work" } },
      copy,
      gitEnv,
    );
    expect(problem).toBe("");
    expect(git(copy, "show", "--name-only", "--format=", "HEAD")).toBe("left.ts");
  });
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

  test("every contained kind is boxed unless an owner file's lever names it (KIT_CONTAINED_UNBOXED, * = all)", () => {
    // the lever skips files inside the runner's checkout: run from / (TMPDIR may sit inside this checkout)
    const cwd0 = process.cwd();
    process.chdir("/");
    try {
      const dir = temp();
      const host = join(dir, "host.env");
      const prod = join(dir, "autopilot.env");
      expect(boxesKind("bugfix", { KIT_HOST_ENV: join(dir, "none.env") })).toBe(true); // no setting: boxed
      writeFileSync(host, "KIT_SANDBOX_KINDS=bugfix\nKIT_CONTAINED_UNBOXED=blog, custom # keywords later\n", {
        mode: 0o600,
      });
      expect(boxesKind("growth", { KIT_HOST_ENV: host })).toBe(true); // the old opt-in list no longer narrows
      expect(boxesKind("blog", { KIT_HOST_ENV: host })).toBe(false);
      expect(boxesKind("keywords", { KIT_HOST_ENV: host })).toBe(true); // a comment is no kind
      // the process environment never sets it (a .env in the checkout would)
      expect(boxesKind("bugfix", { KIT_HOST_ENV: host, KIT_CONTAINED_UNBOXED: "*" })).toBe(true);
      // a product env file that has the key wins, set empty = box everything
      writeFileSync(prod, "KIT_CONTAINED_UNBOXED=*\n", { mode: 0o600 });
      expect(boxesKind("bugfix", { KIT_HOST_ENV: host, KIT_ENV_FILES: prod })).toBe(false);
      writeFileSync(prod, "KIT_CONTAINED_UNBOXED=\n");
      expect(boxesKind("blog", { KIT_HOST_ENV: host, KIT_ENV_FILES: prod })).toBe(true);
      // a malformed list, a file others can write, a link: boxed
      writeFileSync(prod, "KIT_CONTAINED_UNBOXED=blog;rm\n");
      expect(boxesKind("blog", { KIT_HOST_ENV: host, KIT_ENV_FILES: prod })).toBe(true);
      writeFileSync(prod, "KIT_CONTAINED_UNBOXED=*\n");
      chmodSync(prod, 0o666);
      expect(boxesKind("bugfix", { KIT_HOST_ENV: join(dir, "none.env"), KIT_ENV_FILES: prod })).toBe(true);
      chmodSync(prod, 0o600);
      symlinkSync(prod, join(dir, "link.env"));
      expect(boxesKind("bugfix", { KIT_HOST_ENV: join(dir, "none.env"), KIT_ENV_FILES: join(dir, "link.env") })).toBe(
        true,
      );
      // a link anywhere in the list boxes everything (never falls through to a looser file)
      expect(boxesKind("blog", { KIT_HOST_ENV: host, KIT_ENV_FILES: join(dir, "link.env") })).toBe(true);
      // the shim sources the files in order: the last one that sets the key wins (common first, product last)
      const common = join(dir, "common.env");
      writeFileSync(common, "KIT_CONTAINED_UNBOXED=*\r\n", { mode: 0o600 });
      writeFileSync(prod, "KIT_CONTAINED_UNBOXED=\r\n");
      expect(boxesKind("bugfix", { KIT_HOST_ENV: host, KIT_ENV_FILES: `${common}:${prod}` })).toBe(true);
      // `job:<id>` unboxes that one job only; the rest of its kind stays boxed
      writeFileSync(prod, "KIT_CONTAINED_UNBOXED=job:launch, keywords\n");
      expect(boxesKind("custom", { KIT_HOST_ENV: host, KIT_ENV_FILES: prod }, "launch")).toBe(false);
      expect(boxesKind("custom", { KIT_HOST_ENV: host, KIT_ENV_FILES: prod }, "aso")).toBe(true);
      expect(boxesKind("keywords", { KIT_HOST_ENV: host, KIT_ENV_FILES: prod }, "keywords")).toBe(false);
      // a follow-up is never unboxed by the lever: not by its kind, its job id or `*`
      writeFileSync(prod, "KIT_CONTAINED_UNBOXED=followup,job:ops-followup\n");
      expect(boxesKind("followup", { KIT_HOST_ENV: host, KIT_ENV_FILES: prod }, "ops-followup")).toBe(true);
      writeFileSync(prod, "KIT_CONTAINED_UNBOXED=*\n");
      expect(boxesKind("followup", { KIT_HOST_ENV: host, KIT_ENV_FILES: prod }, "ops-followup")).toBe(true);
      expect(boxesKind("custom", { KIT_HOST_ENV: host, KIT_ENV_FILES: prod }, "aso")).toBe(false);
      writeFileSync(prod, "KIT_CONTAINED_UNBOXED=job:Launch\n"); // not a job id: malformed, box all
      expect(boxesKind("custom", { KIT_HOST_ENV: host, KIT_ENV_FILES: prod }, "Launch")).toBe(true);
      // a job id in the host file (every product reads it) is malformed there: box everything
      const hostJob = join(dir, "host-job.env");
      writeFileSync(hostJob, "KIT_CONTAINED_UNBOXED=job:launch,blog\n", { mode: 0o600 });
      expect(boxesKind("custom", { KIT_HOST_ENV: hostJob }, "launch")).toBe(true);
      expect(boxesKind("blog", { KIT_HOST_ENV: hostJob }, "blog")).toBe(true);
      // a shared env file listed before the product's own (commonEnv) may not name a job either
      expect(
        boxesKind("custom", { KIT_HOST_ENV: host, KIT_ENV_FILES: `${hostJob}:${join(dir, "none.env")}` }, "launch"),
      ).toBe(true);
      writeFileSync(prod, "KIT_CONTAINED_UNBOXED=\r\n");
      // a file inside the checkout the runner works in is the repository's, not the owner's
      {
        process.chdir(dir);
        expect(boxesKind("bugfix", { KIT_HOST_ENV: join(dir, "none.env"), KIT_ENV_FILES: common })).toBe(true);
        process.chdir("/");
        expect(boxesKind("bugfix", { KIT_HOST_ENV: join(dir, "none.env"), KIT_ENV_FILES: common })).toBe(false);
      }
    } finally {
      process.chdir(cwd0);
    }
  });
});
