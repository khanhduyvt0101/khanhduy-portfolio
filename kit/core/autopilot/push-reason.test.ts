// A refused run-branch push says why (git.ts `push`): the ref status and forge hook lines lead the error, not only
// git's "failed to push some refs" (a runner_error with no cause before).
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { push, pushResumed, type Worktree } from "./src/git.ts";
import { gateCompleteness } from "./src/trust/env.ts";
import { realExec } from "./src/util.ts";

const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};

function repos() {
  const root = mkdtempSync(join(tmpdir(), "kit-push-"));
  const bare = join(root, "origin.git");
  const a = join(root, "a");
  const b = join(root, "b");
  git(root, "init", "--quiet", "--bare", "-b", "main", bare);
  for (const d of [a, b]) {
    git(root, "clone", "--quiet", bare, d);
    git(d, "config", "user.email", "t@example.com");
    git(d, "config", "user.name", "t");
    git(d, "config", "commit.gpgsign", "false");
  }
  git(a, "commit", "--quiet", "--allow-empty", "-m", "base");
  git(a, "push", "--quiet", "origin", "HEAD:main");
  return { root, bare, a, b };
}

const wt = (dir: string, branch: string): Worktree => ({
  dir,
  branch,
  remove: async () => {},
  handOver: async () => {},
});

describe("git push reasons", () => {
  test("a stale lease names the refused ref, not only 'failed to push'", async () => {
    const { root, a, b } = repos();
    try {
      git(a, "checkout", "--quiet", "-b", "ap/blog/run1");
      git(a, "commit", "--quiet", "--allow-empty", "-m", "run work");
      git(a, "push", "--quiet", "origin", "ap/blog/run1");
      // someone else moves the run branch meanwhile; a's remote-tracking ref is now stale
      git(b, "fetch", "--quiet", "origin", "ap/blog/run1:ap/blog/run1");
      git(b, "checkout", "--quiet", "ap/blog/run1");
      git(b, "commit", "--quiet", "--allow-empty", "-m", "other");
      git(b, "push", "--quiet", "origin", "ap/blog/run1");
      git(a, "commit", "--quiet", "--amend", "--allow-empty", "-m", "run work 2");
      const err = await pushResumed(realExec, wt(a, "ap/blog/run1")).then(
        () => "",
        (e: Error) => e.message,
      );
      expect(err).toMatch(/^git push: exit 1: /);
      expect(err).toMatch(/ap\/blog\/run1.*(stale info|rejected)/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a forge hook's refusal reaches the error", async () => {
    const { root, bare, a } = repos();
    try {
      const hook = join(bare, "hooks", "pre-receive");
      writeFileSync(hook, "#!/bin/sh\necho 'branch protected by policy X' >&2\nexit 1\n");
      chmodSync(hook, 0o755);
      git(a, "commit", "--quiet", "--allow-empty", "-m", "more");
      const err = await push(realExec, ["origin", "HEAD:main"], a).then(
        () => "",
        (e: Error) => e.message,
      );
      expect(err).toContain("remote: branch protected by policy X");
      expect(err).toMatch(/pre-receive hook declined|rejected/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a local pre-push hook's refusal shows its output, after one more try", async () => {
    const { root, a } = repos();
    try {
      const hook = join(a, ".git", "hooks", "pre-push");
      writeFileSync(hook, "#!/bin/sh\necho 'step gate: typecheck failed (boom)'\nexit 1\n");
      chmodSync(hook, 0o755);
      git(a, "commit", "--quiet", "--allow-empty", "-m", "more");
      const err = await push(realExec, ["origin", "HEAD:refs/heads/ap/blog/run2"], a).then(
        () => "",
        (e: Error) => e.message,
      );
      expect(err).toContain("(after 2 tries)");
      expect(err).toContain("hook: step gate: typecheck failed (boom)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a local hook that fails once (a loaded host) does not fail the run", async () => {
    const { root, a } = repos();
    try {
      const mark = join(root, "failed-once");
      const hook = join(a, ".git", "hooks", "pre-push");
      writeFileSync(hook, `#!/bin/sh\n[ -e ${mark} ] && exit 0\ntouch ${mark}\necho 'gate timed out'\nexit 1\n`);
      chmodSync(hook, 0o755);
      git(a, "commit", "--quiet", "--allow-empty", "-m", "flaky");
      await push(realExec, ["origin", "HEAD:refs/heads/ap/blog/run3"], a);
      expect(git(a, "ls-remote", "origin", "refs/heads/ap/blog/run3")).toStartWith(git(a, "rev-parse", "HEAD"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the pre-push fast gate is not held to cover the change (the runner gated the tree already)", async () => {
    const { root, a } = repos();
    const was = process.env.KIT_GATE_REQUIRE_COMPLETE;
    try {
      // a runner whose environment demands complete gates (an untrusted run's worktree commands get "1")
      process.env.KIT_GATE_REQUIRE_COMPLETE = "1";
      const hook = join(a, ".git", "hooks", "pre-push");
      writeFileSync(
        hook,
        "#!/bin/sh\n[ \"$KIT_GATE_REQUIRE_COMPLETE\" = 1 ] && { echo 'gate fast checked nothing'; exit 5; }\nexit 0\n",
      );
      chmodSync(hook, 0o755);
      git(a, "commit", "--quiet", "--allow-empty", "-m", "blog post");
      await push(realExec, ["origin", "HEAD:refs/heads/ap/blog/run4"], a);
      expect(git(a, "ls-remote", "origin", "refs/heads/ap/blog/run4")).toStartWith(git(a, "rev-parse", "HEAD"));
      // the tainted runner's env filter keeps the push's "0" and demands "1" of everything else
      expect(gateCompleteness({ KIT_GATE_REQUIRE_COMPLETE: "0" })).toBe("0");
      expect(gateCompleteness({})).toBe("1");
      expect(gateCompleteness({ KIT_GATE_REQUIRE_COMPLETE: undefined })).toBe("1");
      expect(gateCompleteness({ KIT_GATE_REQUIRE_COMPLETE: "" })).toBe("1");
    } finally {
      if (was === undefined) delete process.env.KIT_GATE_REQUIRE_COMPLETE;
      else process.env.KIT_GATE_REQUIRE_COMPLETE = was;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a push that works returns quietly", async () => {
    const { root, a } = repos();
    try {
      git(a, "commit", "--quiet", "--allow-empty", "-m", "ok");
      await push(realExec, ["origin", "HEAD:main"], a);
      expect(git(a, "ls-remote", "origin", "refs/heads/main")).toStartWith(git(a, "rev-parse", "HEAD"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
