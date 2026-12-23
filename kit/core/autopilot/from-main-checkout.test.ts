// scripts/from-main-checkout.sh: the shared "release from the clean main checkout" deploy wrapper.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judge } from "../cli/src/release/result.ts";

const script = join(import.meta.dir, "scripts", "from-main-checkout.sh");
// realpath: macOS tmpdir() is /var/..., a symlink to /private/var/... that git and $PWD report.
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "kit-from-main-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const env: Record<string, string | undefined> = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};
for (const k of Object.keys(env))
  if (k.startsWith("GIT_DIR") || k === "GIT_INDEX_FILE" || k === "GIT_WORK_TREE") delete env[k];
const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync("git", a, { cwd, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** origin with two commits; `main` checkout at the first; a run worktree on a PR branch. */
function setup(name: string) {
  const origin = join(tmp, `${name}.git`);
  const seed = join(tmp, `${name}-seed`);
  const main = join(tmp, `${name}-main`);
  git(tmp, "init", "-q", "--bare", "-b", "main", origin);
  git(tmp, "clone", "-q", origin, seed);
  writeFileSync(join(seed, "app.txt"), "v1\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "v1");
  git(seed, "push", "-q", "origin", "HEAD:main");
  git(tmp, "clone", "-q", origin, main);
  writeFileSync(join(seed, "app.txt"), "v2\n");
  git(seed, "commit", "-qam", "v2");
  git(seed, "push", "-q", "origin", "HEAD:main");
  const merged = git(seed, "rev-parse", "HEAD");
  const run = join(tmp, `${name}-run`);
  git(main, "worktree", "add", "-q", "-b", "pr", run);
  return { main, run, merged };
}
const release = (cwd: string, commit: string, extra: Record<string, string> = {}) =>
  spawnSync("bash", [script, "bash", "-c", 'echo "$PWD $KIT_RELEASE_FROM $(cat app.txt)" > released.txt'], {
    cwd,
    env: { ...env, KIT_COMMIT: commit, ...extra },
    encoding: "utf8",
  });

describe.skipIf(process.platform === "win32")("from-main-checkout.sh", () => {
  test("from the run worktree: releases in the main checkout fast-forwarded to origin/main", () => {
    const { main, run, merged } = setup("ok");
    const before = git(main, "rev-parse", "HEAD");
    const r = release(run, merged);
    expect(r.stderr).toContain("from-main-checkout:");
    expect(r.status).toBe(0);
    expect(readFileSync(join(main, "released.txt"), "utf8").trim()).toBe(`${main} ${before} v2`);
  });

  test("a checkout another run already fast-forwarded past the commit: diffs from the commit's parent, not HEAD", () => {
    const { main, run, merged } = setup("ahead");
    const before = git(main, "rev-parse", "HEAD");
    // an earlier run (another job, a refusal) fast-forwarded the checkout and shipped nothing
    git(main, "fetch", "-q", "origin");
    git(main, "merge", "-q", "--ff-only", "origin/main");
    expect(release(run, merged).status).toBe(0);
    expect(readFileSync(join(main, "released.txt"), "utf8").trim()).toBe(`${main} ${before} v2`);
    // a known release on HEAD still wins
    expect(release(run, merged, { KIT_LAST_DEPLOYED: merged }).status).toBe(0);
    expect(readFileSync(join(main, "released.txt"), "utf8").trim()).toBe(`${main} ${merged} v2`);
  });

  test("a pinned @kit copy that differs from .kit/pin is dropped and reinstalled although HEAD did not move", () => {
    // kit-runner-sync already fast-forwarded the checkout (and its pin): no diff, but Bun kept the old revision's copy
    // (same store name) with a stale tail -> the release bundled the old @kit package
    const { main, run, merged } = setup("stale-pin");
    git(main, "fetch", "-q", "origin");
    git(main, "merge", "-q", "--ff-only", "origin/main");
    const pin = join(tmp, "stale-pin-rev");
    mkdirSync(join(pin, "packages", "@kit", "watch"), { recursive: true });
    writeFileSync(join(pin, "packages", "@kit", "watch", "package.json"), '{"name":"@kit/watch"}\n');
    mkdirSync(join(main, ".kit"));
    symlinkSync(pin, join(main, ".kit", "pin"));
    const copy = join(main, "node_modules", ".bun", "@kit+watch@file+.kit+pin+packages+@kit+watch+0441d6f8f57aca1e");
    mkdirSync(join(copy, "node_modules", "@kit", "watch"), { recursive: true });
    writeFileSync(
      join(copy, "node_modules", "@kit", "watch", "package.json"),
      '{"name":"@kit/watch"}\nreact": "^19"\n}\n',
    );
    const bin = join(tmp, "stale-pin-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "bun"), `#!/bin/bash\necho "$*" >> ${join(tmp, "stale-pin-bun.log")}\n`, { mode: 0o755 });
    const r = release(run, merged, { PATH: `${bin}:${process.env.PATH}` });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("pinned @kit copies differ from .kit/pin");
    expect(existsSync(copy)).toBe(false);
    expect(readFileSync(join(tmp, "stale-pin-bun.log"), "utf8").trim()).toBe("install --frozen-lockfile");
  });

  test("refuses a dirty main checkout (3) and a merge commit that is not on origin/main (4)", () => {
    const dirty = setup("dirty");
    writeFileSync(join(dirty.main, "app.txt"), "local\n");
    expect(release(dirty.run, dirty.merged).status).toBe(3);
    const stray = setup("stray");
    writeFileSync(join(stray.run, "x.txt"), "x\n");
    git(stray.run, "add", "-A");
    git(stray.run, "commit", "-qm", "not merged");
    expect(release(stray.run, git(stray.run, "rev-parse", "HEAD")).status).toBe(4);
  });

  test("under kit release a refusal is exit 4 with an unchanged result (release contract)", () => {
    const dirty = setup("dirty-kr");
    writeFileSync(join(dirty.main, "app.txt"), "local\n");
    const result = join(tmp, "dirty-kr-result.json");
    expect(release(dirty.run, dirty.merged, { KIT_RESULT: result }).status).toBe(4);
    const r = JSON.parse(readFileSync(result, "utf8"));
    expect([r.state, r.targets]).toEqual(["unchanged", []]);
    expect(judge(4, r).outcome).toBe("unchanged");
  });

  test("KIT_MAIN_CHECKOUT names a main checkout elsewhere; KIT_COMMIT is required", () => {
    const { main, merged } = setup("named");
    const r = release(tmp, merged, { KIT_MAIN_CHECKOUT: main });
    expect(r.status).toBe(0);
    expect(readFileSync(join(main, "released.txt"), "utf8")).toContain(" v2");
    expect(release(main, "").status).not.toBe(0);
  });
});
