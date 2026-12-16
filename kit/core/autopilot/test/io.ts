#!/usr/bin/env bun
/**
 * File output for command lines in tests that must run in `sh` and in `cmd.exe` alike:
 *   io.ts append <file>            appends stdin to the file (a report sink)
 *   io.ts write <file> <word...>   writes the words as one line; `env:NAME` is the value of that variable
 */
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";

const [mode, file = "", ...words] = process.argv.slice(2);
if (mode === "append") appendFileSync(file, await Bun.stdin.text());
else if (mode === "write")
  writeFileSync(file, `${words.map((w) => (w.startsWith("env:") ? (process.env[w.slice(4)] ?? "") : w)).join(" ")}\n`);
else if (mode === "controller" || mode === "verify-controller") {
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args]);
    assert.equal(r.exitCode, 0, r.stderr.toString());
    return r.stdout.toString().trim();
  };
  const { KIT_PR_HEAD, KIT_COMMIT, KIT_PR_URL, KIT_JOB } = process.env;
  assert.equal(KIT_PR_URL, "https://git.example/acme/demo/pull/12");
  assert.equal(KIT_JOB, "handoff");
  const head = git("rev-parse", "HEAD");
  if (mode === "verify-controller") {
    assert.equal(KIT_COMMIT, head);
    assert.notEqual(KIT_PR_HEAD, head);
    writeFileSync(file, head);
    if (words[0] === "verify-fails") process.exit(8);
  } else {
    assert.equal(KIT_COMMIT, "");
    assert.equal(KIT_PR_HEAD, head);
    // on the run branch (unboxed) or detached at the decided head (a boxed run): the PR branch holds that head
    const sym = Bun.spawnSync(["git", "symbolic-ref", "-q", "HEAD"]);
    if (sym.exitCode === 0) {
      const branch = sym.stdout.toString().trim();
      assert.equal(git("ls-remote", "origin", branch), `${head}\t${branch}`);
    } else assert.match(git("ls-remote", "origin", "refs/heads/ap/*"), new RegExp(`^${head}\t`, "m"));
    const base = git("ls-remote", "origin", "refs/heads/main").split("\t")[0];
    assert.equal(base, git("rev-parse", "HEAD^")); // Kit has not merged the PR.
    writeFileSync(file, head);
    // the gate steps a boxed run left to the controller (security.md rule 13)
    if (process.env.KIT_HOST_STEPS) writeFileSync(`${file}.host-steps`, process.env.KIT_HOST_STEPS);
    if (words[0] === "refused") process.exit(9);
    else if (words[0] === "malformed") console.log(head.slice(0, 12));
    else if (words[0] === "unmerged") console.log(head);
    else if (words[0] === "old-base") console.log(base);
    else if (words[0] === "scheduled")
      console.log("booked\nKIT_DEPLOY_SCHEDULED: 2026-12-07 05:50 +07 (maintenance window)");
    else {
      git("checkout", "--quiet", "--detach", head);
      git("commit", "--quiet", "--amend", "-m", "controller merge");
      const merged = git("rev-parse", "HEAD");
      git("commit", "--quiet", "--allow-empty", "-m", "later base commit");
      git("push", "--quiet", "origin", "HEAD:main");
      console.log(`controller finished\n${merged}`);
    }
  }
} else process.exit(2);
