/**
 * Stand-in for the OS sandbox of reader sessions in tests (`RunOptions.sandbox`; the real box needs root on a systemd
 * host): logs each session to `$FAKE_DIR/sandbox.jsonl`, then runs the driver command in the worktree like the real
 * box does inside its unit.
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACK, type BoxFactory, cloneAt, copyBack } from "../src/sandbox/box.ts";
import { type ContainedFactory, importWork, takeBundle } from "../src/sandbox/contained.ts";
import { postlude } from "../src/sandbox/inner.ts";
import { realExec } from "../src/util.ts";

/** `FAKE_RELAY_QUOTA=<credential>`: the stand-in's relay saw the upstream say the quota is used up. */
const fakeQuota = () =>
  process.env.FAKE_RELAY_QUOTA
    ? {
        credential: process.env.FAKE_RELAY_QUOTA,
        used: true,
        until: null,
        why: "the model upstream said the quota is used up (429)",
      }
    : null;

export const fakeBox =
  (fakeDir: string): BoxFactory =>
  (o) => ({
    quota: fakeQuota,
    exec: async (cmd, opts = {}) => {
      appendFileSync(
        join(fakeDir, "sandbox.jsonl"),
        `${JSON.stringify({ dir: o.worktree, command: cmd.at(-1), profile: opts.env?.KIT_RUN_PROFILE })}\n`,
      );
      const r = await realExec(cmd, { ...opts, cwd: o.worktree });
      // like the real box: a session that timed out brings back only what the caller salvages
      if (r.code === 124)
        for (const f of BACK) if (!o.salvage?.includes(f)) rmSync(join(o.worktree, ".autopilot", f), { force: true });
      return r;
    },
  });

/**
 * Stand-in for a contained run's box (`RunOptions.contained`): the same copy, postlude, bundle and import as the real
 * one (`sandbox/contained.ts`), only the command runs as this user in a temp folder instead of a systemd unit. Logs
 * each phase to `$FAKE_DIR/contained.jsonl`.
 */
export const fakeContained =
  (fakeDir: string): ContainedFactory =>
  (o) => ({
    quota: fakeQuota,
    phase: async (p) => {
      appendFileSync(
        join(fakeDir, "contained.jsonl"),
        `${JSON.stringify({ kind: p.kind, head: p.head, base: p.base, command: p.command, profile: p.env?.KIT_RUN_PROFILE, hosts: p.hosts ?? [] })}\n`,
      );
      const box = mkdtempSync(join(tmpdir(), "kit-fake-box-"));
      try {
        const repo = join(box, "repo");
        const fork = (await realExec(["git", "merge-base", p.head, p.base], { cwd: o.repoDir })).stdout.trim();
        await cloneAt(realExec, o.repoDir, repo, {
          head: p.head,
          base: p.base,
          baseBranch: o.baseBranch,
          timeoutS: 120,
        });
        writeFileSync(join(repo, ".autopilot", ".gitignore"), "*\n");
        if (p.prompt !== undefined) writeFileSync(join(repo, ".autopilot", "prompt.md"), p.prompt);
        const here = join(import.meta.dir, "..", "src", "sandbox", "rebase.ts");
        const command = p.kind === "rebase" ? `bun ${here} ${o.baseBranch}` : p.command;
        const env = { ...(process.env as Record<string, string>), ...(p.env as Record<string, string>) };
        const r = await realExec(["sh", "-c", command], { cwd: repo, env, stdin: p.stdin, timeoutS: p.timeoutS });
        mkdirSync(join(box, "out"));
        postlude({ out: join(box, "out"), base: fork, ...(p.commit ? { commit: p.commit } : {}) }, repo, env);
        const tmp = mkdtempSync(join(tmpdir(), "kit-fake-out-"));
        let head = p.head;
        try {
          const bundle = takeBundle(box, tmp);
          if (bundle) head = await importWork(realExec, o.repoDir, bundle, fork, p.base, o.runId);
          else if (p.kind === "rebase" && /^KIT_REBASE: applied$/m.test(r.stdout)) head = p.base;
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
        if (p.kind === "session") copyBack(join(repo, ".autopilot"), join(o.worktree, ".autopilot"), true);
        return { ...r, stderr: `${r.stderr}\n[sandbox] ${p.kind} ran in a stand-in box`, head, unit: "fake" };
      } finally {
        rmSync(box, { recursive: true, force: true });
      }
    },
  });
