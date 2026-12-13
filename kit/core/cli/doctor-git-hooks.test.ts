import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOOK_MARKER, installHooks } from "./scripts/hooks-install.ts";
import { installedHooks, prepareInstallsHooks } from "./src/commands/doctor-checks.ts";

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

// A product's owner-rule pass: doctor passed on lefthook.yml alone while no hook was installed, and `lefthook install`
// bound the shared hooks to the worktree that ran it (removing that worktree broke them).
test("doctor flags hooks that are not installed; the kit stub runs the lefthook of the worktree in use and fails closed", () => {
  const base = mkdtempSync(join(tmpdir(), "kit-hooks-"));
  try {
    const main = join(base, "main");
    mkdirSync(main);
    git(main, "init", "-q", "-b", "main");
    git(main, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
    writeFileSync(join(main, "lefthook.yml"), "extends:\n  - kit/core/config/lefthook.base.yml\n");

    expect(installedHooks(main)?.message).toContain("pre-commit hook not installed");
    mkdirSync(join(main, ".git", "hooks"), { recursive: true });
    writeFileSync(
      join(main, ".git", "hooks", "pre-commit"),
      "#!/bin/sh\n# lefthook\n/gone/worktree/lefthook run pre-commit\n",
    );
    expect(installedHooks(main)?.message).toContain("not the kit stub");

    installHooks(main);
    expect(readFileSync(join(main, ".git", "hooks", "pre-push"), "utf8")).toContain(HOOK_MARKER);
    expect(installedHooks(main)?.path).toBe("node_modules/.bin/lefthook");

    // A fake lefthook (JS, run by bun like the real bin/index.js) in this worktree: the finding is gone and the hook runs it.
    mkdirSync(join(main, "node_modules", ".bin"), { recursive: true });
    writeFileSync(
      join(main, "node_modules", ".bin", "lefthook"),
      "console.log('ran ' + process.argv.slice(2).join(' '))\n",
    );
    expect(installedHooks(main)).toBeNull();
    const hook = join(main, ".git", "hooks", "pre-push");
    const ran = spawnSync(hook, ["origin"], { cwd: main, encoding: "utf8" });
    expect(ran.status).toBe(0);
    expect(ran.stdout).toContain("ran run --no-auto-install pre-push origin");

    // A second worktree without its own install shares the hooks dir: the hook refuses instead of passing silently,
    // and keeps working in the first worktree after the second is removed.
    const other = join(base, "other");
    git(main, "worktree", "add", "-q", other);
    const refused = spawnSync(hook, [], { cwd: other, encoding: "utf8" });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("lefthook is not installed in");
    git(main, "worktree", "remove", other);
    expect(spawnSync(hook, [], { cwd: main, encoding: "utf8" }).status).toBe(0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// Adopted repos without the kit `prepare` got hooks on one machine only: a fresh clone or worktree had none.
test("prepare must run the kit hook installer, directly or from the script it calls", () => {
  const root = mkdtempSync(join(tmpdir(), "kit-prepare-"));
  try {
    const pkg = (prepare?: string) =>
      writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: prepare ? { prepare } : {} }));
    pkg();
    expect(prepareInstallsHooks(root)).toBe(false);
    pkg("bun kit/core/cli/scripts/hooks-install.ts");
    expect(prepareInstallsHooks(root)).toBe(true);
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts", "prepare.ts"), "await codegen();\n");
    pkg("bun scripts/prepare.ts");
    expect(prepareInstallsHooks(root)).toBe(false);
    writeFileSync(join(root, "scripts", "prepare.ts"), 'await import("../kit/core/cli/scripts/hooks-install.ts");\n');
    expect(prepareInstallsHooks(root)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
