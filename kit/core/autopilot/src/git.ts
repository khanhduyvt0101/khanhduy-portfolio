import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearPinnedBunCopies } from "../../cli/src/pinned-bun-install.ts";
import { productEnv } from "../../gates/src/pin.ts";
import { parseFixes } from "./issues.ts";
import { ownFolder, ownWrite } from "./trust/own-fs.ts";
import type { Exec, Job, Settings } from "./types.ts";
import { render, shell } from "./util.ts";

/**
 * Git steps around the agent: a worktree per run, the work it left, the PR and the merge. The runner makes the
 * worktree itself (three git commands) because the gate, the merge and the deploy must run on exactly the tree
 * the agent produced, at a path the runner knows. PR commands come from `autopilot.pr` (config.ts has defaults).
 */
async function out(
  exec: Exec,
  cmd: string[],
  cwd: string,
  timeoutS = 300,
  env?: Record<string, string>,
): Promise<string> {
  const r = await exec(cmd, env ? { cwd, timeoutS, env } : { cwd, timeoutS });
  if (r.code !== 0)
    throw new Error(`${cmd.slice(0, 3).join(" ")}: exit ${r.code}: ${(r.stderr || r.stdout).trim().slice(-300)}`);
  return r.stdout.trim();
}

/**
 * `git push` that says WHY it was refused. With `--quiet` git printed only "error: failed to push some refs",
 * so a refused run branch (stale lease, non-fast-forward, a forge hook) failed as runner_error with no cause
 * (a blog run). Without it the ref status (` ! [rejected] ... (stale info)`, `remote:` hook
 * lines) goes to stderr; those lines lead the error, before git's hints can push them out of the 300-char tail.
 * A refusal with no ref status at all came from the LOCAL pre-push hook (the product's hook runner prints its steps
 * on stdout): that output's tail goes into the error too (two blog runs failed with nothing but "failed to push some
 * refs"), and such a push is tried once more: the tree was gated already, nothing reached the forge, and a hook that
 * failed on a loaded host must not fail a finished run.
 */
export async function push(exec: Exec, args: string[], cwd: string, timeoutS = 300, retries = 1): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    // the push runs the product's pre-push hook (its vendored Kit gate): never with the dispatch pin (pin.ts productEnv);
    // that fast gate is a pre-check of a tree the runner's complete gate judged already (or a job without a gate), so
    // it is not held to cover the change (trust/env.ts gateCompleteness)
    const env = productEnv({ KIT_GATE_REQUIRE_COMPLETE: "0" });
    const r = await exec(["git", "push", "--porcelain", ...args], { cwd, timeoutS, env });
    if (r.code === 0) return;
    const all = `${r.stdout}\n${r.stderr}`.split("\n").map((l) => l.trimEnd());
    const why = all.filter((l) => /^(!|\s*!\s|remote: )/.test(l) && !/^remote:\s*$/.test(l)).map((l) => l.trim());
    const err = all.filter((l) => /^(error|fatal):/.test(l));
    const local = why.length === 0;
    if (local && attempt < retries) continue;
    const hook = local
      ? all
          .map((l) => l.trim())
          .filter((l) => l && !/^(hint|error|fatal):/.test(l) && !/^To /.test(l) && l !== "Done")
          .slice(-8)
          .map((l) => `hook: ${l}`)
      : [];
    const text = [...new Set([...why, ...err, ...hook])].join(" | ") || (r.stderr || r.stdout).trim();
    throw new Error(`git push: exit ${r.code}${attempt ? ` (after ${attempt + 1} tries)` : ""}: ${text.slice(0, 900)}`);
  }
}

export interface Worktree {
  dir: string;
  branch: string;
  /** Remove the directory; the branch (with everything committed) stays unless `dropBranch`. */
  remove(dropBranch: boolean): Promise<void>;
  /** Give the tree and its git admin dir to `autopilot.worktrees.owner` (no-op when unset). */
  handOver(): Promise<void>;
}

async function baseRef(s: Settings, exec: Exec, cwd: string): Promise<string> {
  const fetched = await exec(["git", "fetch", "--quiet", "origin", s.baseBranch], { cwd, timeoutS: 300 });
  return fetched.code === 0 ? `origin/${s.baseBranch}` : s.baseBranch;
}

/**
 * Put the run's commits on the newest base before the PR: concurrent runs and humans move the base while an
 * agent works, and a gate result on an old base proves nothing about the merge. `same`: the base did not move;
 * `rebased`: it moved and the work still applies (the caller gates again); `applied`: it moved and already holds the
 * whole change (nothing left to merge); `conflict`: it no longer applies.
 * A plain rebase that conflicts is tried once more commit by commit, dropping the run's housekeeping commits that no
 * longer apply (a `docs: lessons` line main rewrote meanwhile, files the gate regenerated) and commits main already
 * holds: a lessons-only conflict failed a whole bugfix run as `merge_conflict` although its change was on main.
 */
export async function onNewestBase(
  s: Settings,
  exec: Exec,
  dir: string,
  /** the base to rebase on, already fetched (a contained run's box has no network): no fetch then */
  known?: string,
): Promise<"same" | "rebased" | "applied" | "conflict"> {
  const ref = known ?? (await baseRef(s, exec, dir));
  const tip = await out(exec, ["git", "rev-parse", ref], dir);
  if ((await out(exec, ["git", "merge-base", "HEAD", ref], dir)) === tip) return "same";
  const ahead = async () => Number(await out(exec, ["git", "rev-list", "--count", `${ref}..HEAD`], dir));
  if ((await exec(["git", "rebase", "--quiet", ref], { cwd: dir, timeoutS: 300 })).code === 0)
    return (await ahead()) ? "rebased" : "applied";
  await exec(["git", "rebase", "--abort"], { cwd: dir });
  const replay = await replayDroppingStale(exec, dir, ref);
  if (replay !== "ok") return "conflict";
  return (await ahead()) ? "rebased" : "applied";
}

/** Housekeeping a run may lose when the base moved under it: lessons lines and files the gate regenerated. */
const STALE_DROPPABLE = /^(docs(\([^)]*\))?: (update )?lessons?$|autopilot\([^)]*\): files the gate regenerated)/i;

/**
 * Replay the run's commits onto `ref` one by one. A commit that no longer applies is dropped when it is droppable
 * housekeeping or brings nothing the base lacks (empty once picked); any other conflict restores the branch as it was.
 */
async function replayDroppingStale(exec: Exec, dir: string, ref: string): Promise<"ok" | "conflict"> {
  const orig = await out(exec, ["git", "rev-parse", "HEAD"], dir);
  // the run's own commits, oldest first, without those whose patch the base already has
  const list = await out(
    exec,
    ["git", "log", "--reverse", "--no-merges", "--right-only", "--cherry-pick", "--format=%H%x01%s", `${ref}...HEAD`],
    dir,
  );
  await out(exec, ["git", "reset", "--quiet", "--hard", ref], dir);
  for (const line of list.split("\n").filter(Boolean)) {
    const [sha = "", subject = ""] = line.split("\x01");
    if ((await exec(["git", "cherry-pick", "--allow-empty", sha], { cwd: dir, timeoutS: 300 })).code === 0) {
      // picked but empty: the base already holds it
      if ((await exec(["git", "diff", "--quiet", "HEAD~1", "HEAD"], { cwd: dir })).code === 0)
        await out(exec, ["git", "reset", "--quiet", "--hard", "HEAD~1"], dir);
      continue;
    }
    const unmerged = (await exec(["git", "diff", "--name-only", "--diff-filter=U"], { cwd: dir })).stdout.trim();
    await exec(["git", "cherry-pick", "--abort"], { cwd: dir });
    if (!unmerged || STALE_DROPPABLE.test(subject.trim())) continue;
    await out(exec, ["git", "reset", "--quiet", "--hard", orig], dir);
    return "conflict";
  }
  return "ok";
}

const BRANCH_KEEP_DAYS = 14;

/**
 * Leftovers of runs that died (killed, host restart): worktree folders no live run owns, and local run branches
 * older than two weeks. Runs at the start of every run, so a crash never needs a manual clean-up.
 */
export async function sweepLeftovers(s: Settings, exec: Exec, isLive: (runId: string) => boolean): Promise<void> {
  const root = join(s.worktrees.dir, s.product);
  for (const runId of existsSync(root) ? readdirSync(root) : []) {
    if (isLive(runId)) continue;
    await exec(["git", "worktree", "remove", "--force", join(root, runId)], { cwd: s.repoDir });
    rmSync(join(root, runId), { recursive: true, force: true });
  }
  await exec(["git", "worktree", "prune"], { cwd: s.repoDir });
  const refs = await exec(
    ["git", "for-each-ref", "--format=%(refname:short) %(committerdate:unix)", "refs/heads/ap/"],
    {
      cwd: s.repoDir,
    },
  );
  const old = Date.now() / 1000 - BRANCH_KEEP_DAYS * 86400;
  for (const line of refs.stdout.split("\n").filter(Boolean)) {
    const [branch = "", at = "0"] = line.split(" ");
    if (Number(at) < old && !isLive(branch.split("/").at(-1) ?? ""))
      await exec(["git", "branch", "-D", branch], { cwd: s.repoDir });
  }
}

/**
 * A repo owned by another user than the runner: give that user a worktree the runner made (its tools, gates and
 * release run as that user and must enter and write the tree). No-op without `worktrees.owner`.
 */
export async function handOverTree(s: Settings, exec: Exec, dir: string): Promise<void> {
  if (!s.worktrees.owner) return;
  const admin = await out(exec, ["git", "rev-parse", "--absolute-git-dir"], dir);
  // the runner's fetch/commit/rebase also wrote objects and refs into the shared git dir: a root-owned
  // .git/objects/xx made the owner's own `git fetch` fail in its release tool
  const common = await out(exec, ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], dir);
  await out(exec, ["chown", "-R", s.worktrees.owner, dir, admin, common], dir);
}

/**
 * A fresh worktree on branch `ap/<job>/<run_id>` at the tip of the base branch, dependencies installed. `resume`:
 * the branch of an earlier run instead (its commits, its PR), fetched from origin when it is not here; a list = the
 * first of those runs whose branch still exists (a resume pushes to the branch of the run it resumed).
 */
export async function addWorktree(
  s: Settings,
  exec: Exec,
  job: string,
  runId: string,
  resume?: string | string[],
  /**
   * A contained run (security.md rule 13): the worktree stays on the base (detached) and the run branch is only a ref
   * the runner moves to the commits its box brought back; nothing a session wrote is ever checked out here.
   */
  detach = false,
): Promise<Worktree> {
  const dir = join(s.worktrees.dir, s.product, runId);
  const resumes = resume === undefined ? [] : Array.isArray(resume) ? resume : [resume];
  let branch = resumes.length ? `ap/${job}/${resumes[0]}` : `ap/${job}/${runId}`;
  mkdirSync(join(s.worktrees.dir, s.product), { recursive: true });
  await exec(["git", "worktree", "prune"], { cwd: s.repoDir });
  if (resumes.length) {
    await baseRef(s, exec, s.repoDir); // collectWork counts the commits against the fetched base
    let from = "";
    for (const id of resumes) {
      const b = `ap/${job}/${id}`;
      const remote = await exec(["git", "fetch", "--quiet", "origin", `+refs/heads/${b}:refs/remotes/origin/${b}`], {
        cwd: s.repoDir,
        timeoutS: 300,
      });
      const local = await exec(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${b}`], { cwd: s.repoDir });
      if (local.code !== 0 && remote.code !== 0) continue;
      // the pushed branch is the PR: start from it when it is there
      branch = b;
      from = remote.code === 0 ? `origin/${b}` : b;
      break;
    }
    if (!from) throw new Error(`branch ${branch} of run ${resumes[0]} is gone`);
    if (detach) {
      await out(exec, ["git", "branch", "--force", branch, from], s.repoDir);
      await out(exec, ["git", "worktree", "add", "--quiet", "--detach", dir, `origin/${s.baseBranch}`], s.repoDir);
    } else await out(exec, ["git", "worktree", "add", "--quiet", "-B", branch, dir, from], s.repoDir);
  } else {
    const base = await baseRef(s, exec, s.repoDir);
    if (detach) {
      await out(exec, ["git", "branch", "--force", branch, base], s.repoDir);
      await out(exec, ["git", "worktree", "add", "--quiet", "--detach", dir, base], s.repoDir);
    } else await out(exec, ["git", "worktree", "add", "--quiet", "-b", branch, dir, base], s.repoDir);
  }
  // never through a link the tree carries at `.autopilot` (the runner writes as root; security.md rule 11)
  ownWrite(join(ownFolder(dir, ".autopilot"), ".gitignore"), "*\n");
  const tree: Worktree = {
    dir,
    branch,
    async remove(dropBranch) {
      await exec(["git", "worktree", "remove", "--force", dir], { cwd: s.repoDir });
      rmSync(dir, { recursive: true, force: true });
      if (dropBranch) await exec(["git", "branch", "-D", branch], { cwd: s.repoDir });
    },
    // A repo owned by another user than the runner: its tools (release, install) must enter and write the tree.
    async handOver() {
      await handOverTree(s, exec, dir);
    },
  };
  try {
    if (s.warmCommand) {
      const r = await warmTree(s, exec, dir);
      if (r.code !== 0) throw new Error(`warm command failed (exit ${r.code}): ${r.stderr.trim().slice(-300)}`);
    }
    await tree.handOver();
  } catch (e) {
    await tree.remove(true);
    throw e;
  }
  return tree;
}

/**
 * The product's warm command (its dependency install) in a tree. Copies of pinned `@kit/*` packages are dropped first:
 * Bun recopies them in place without truncating, so a tree whose `.kit/pin` moved got corrupt files
 * (`clearPinnedBunCopies`).
 */
export function warmTree(s: Settings, exec: Exec, dir: string) {
  clearPinnedBunCopies(dir);
  return exec(shell(sharedUmask(s.warmCommand)), { cwd: dir, env: productEnv({}), timeoutS: 1800 });
}

/**
 * A dependency install under umask 022 whatever the runner's (UMask=0077 units). Bun hard-links its cache into every
 * tree and chmods each bin target to `0777 & ~umask` on install: under 077 it closed vitest.mjs, tsc, ... to 0700 in
 * the host's cache and in every other tree linked to it, so a sandbox gate of another run (its own uid) failed with
 * "Permission denied" and called the base red. Nothing secret is installed; the tree's own folder stays private.
 */
export const sharedUmask = (command: string): string =>
  process.platform === "win32" ? command : `umask 022 && ${command}`;

export interface Work {
  commits: number;
  head: string;
  subject: string;
  issues: string[];
  /** Every commit is a `docs: lessons` line: worth keeping on the base, never worth a release. */
  lessonsOnly?: boolean;
}

/** Housekeeping commits that never name a run's work: lessons, the runner's own commits of left-over / regenerated files. */
const HOUSEKEEPING_SUBJECT =
  /^(docs(\([^)]*\))?: (update )?lessons?$|autopilot\([^)]*\): (uncommitted work of run |files the gate regenerated))/i;

/**
 * PR title = the branch's first commit that is not housekeeping (else the first). GitHub titles the squash after the PR,
 * and product release tools read the squash subject: a release branch that committed `docs: lessons` before
 * `release: 1.10.2` landed as `docs: lessons (#53)` and the release tool refused to ship it (an iOS
 * handoff refused `docs: lessons (#35)` the same way).
 */
const LESSONS_SUBJECT = /^docs(\([^)]*\))?: (update )?lessons?$/i;

/** A branch whose commits only add lessons (agent notes): a no-op run, whatever it merged. */
export function lessonsOnly(subjects: string[]): boolean {
  const real = subjects.map((x) => x.trim()).filter(Boolean);
  return real.length > 0 && real.every((x) => LESSONS_SUBJECT.test(x));
}

export function prSubject(subjects: string[]): string {
  const real = subjects.map((x) => x.trim()).filter(Boolean);
  return real.find((x) => !HOUSEKEEPING_SUBJECT.test(x)) ?? real[0] ?? "";
}

/**
 * What the agent produced on the branch. Work left uncommitted is committed by the runner, so the gate checks
 * exactly the tree that gets pushed and nothing is lost when the worktree is removed. The commit runs the repo's hooks
 * like any other (hooks are never bypassed; a host git may refuse the skip flag outright).
 */
export async function collectWork(
  s: Settings,
  exec: Exec,
  dir: string,
  job: Job,
  runId: string,
  /** a contained run: the run branch in the runner's repository (its box committed everything already) */
  ref = "HEAD",
): Promise<Work> {
  if (ref === "HEAD" && (await out(exec, ["git", "status", "--porcelain"], dir))) {
    await out(exec, ["git", "add", "-A"], dir);
    const msg = `autopilot(${job.id}): uncommitted work of run ${runId}`;
    await out(exec, ["git", "commit", "--quiet", "-m", msg], dir, 300, productEnv({}));
  }
  const has = await exec(["git", "rev-parse", "--verify", "--quiet", `origin/${s.baseBranch}`], { cwd: dir });
  const range = `${has.code === 0 ? `origin/${s.baseBranch}` : s.baseBranch}..${ref}`;
  const commits = Number(await out(exec, ["git", "rev-list", "--count", range], dir));
  const log = commits ? await out(exec, ["git", "log", "--format=%B%x00", range], dir) : "";
  const subjects = commits ? await out(exec, ["git", "log", "--format=%s", "--reverse", range], dir) : "";
  return {
    commits,
    head: await out(exec, ["git", "rev-parse", ref], dir),
    subject: prSubject(subjects.split("\n")),
    issues: parseFixes(log.replaceAll("\0", "\n")),
    lessonsOnly: lessonsOnly(subjects.split("\n")),
  };
}

/**
 * Seconds a `git push` may take: the rest of the run's time limit, at least 5 min. The product's pre-push hook runs
 * (never skipped) and can be its full check incl. a native lane (~26 min with a Mac lane), so a fixed
 * 300 s killed the push of a gated, finished run.
 */
export function pushBudgetS(deadline: number, now = Date.now()): number {
  return Math.max(300, Math.floor((deadline - now) / 1000));
}

/**
 * A contained run's push (security.md rule 13): the exact commit its box brought back, from the host worktree (which
 * holds base files only, so its hooks are the base's), with the lease naming what the forge branch must be ("" = it
 * must not exist yet).
 */
export async function pushExact(
  exec: Exec,
  wt: Worktree,
  p: { sha: string; expect: string },
  pushTimeoutS = 300,
): Promise<void> {
  await push(
    exec,
    [`--force-with-lease=refs/heads/${wt.branch}:${p.expect}`, "origin", `${p.sha}:refs/heads/${wt.branch}`],
    wt.dir,
    pushTimeoutS,
  );
}

/** Push a resumed run's branch to its open PR (rebased onto the moved base: with lease, never blind). */
export async function pushResumed(exec: Exec, wt: Worktree, pushTimeoutS = 300): Promise<void> {
  await push(exec, ["--force-with-lease", "origin", wt.branch], wt.dir, pushTimeoutS);
}

/** Push the branch and open the PR with the configured command. Returns the PR URL it printed. */
export async function openPr(
  s: Settings,
  exec: Exec,
  wt: Worktree,
  job: Job,
  runId: string,
  w: Work,
  pushTimeoutS = 300,
  /** `Kit-Taint` line of a change made from outsiders' input (standard `security.md`), else "". */
  taintLine = "",
  /** Where the PR command runs: an untrusted run's worktree is never its cwd (it holds the forge login). */
  forgeCwd = wt.dir,
  /** A contained run: push this exact commit to the branch, the lease naming what the forge branch must be now. */
  pushSha?: { sha: string; expect: string },
  /** The gate did not pass (held or queued): said in the PR instead of "passed". */
  notPassed = "",
): Promise<string> {
  if (pushSha) await pushExact(exec, wt, pushSha, pushTimeoutS);
  else {
    if (job.merge === "controller" && (await out(exec, ["git", "rev-parse", "HEAD"], wt.dir)) !== w.head)
      throw new Error("worktree HEAD changed after the gate");
    // The run branch belongs to the run. An agent that pushed it already (to ship a beta from it) and the runner's
    // rebase onto a moved base leave the remote behind the gated tree: a plain push was refused (non-fast-forward) and
    // failed a finished, gated run as runner_error. The lease still refuses a branch someone else pushed meanwhile.
    await push(exec, ["--force-with-lease", "origin", wt.branch], wt.dir, pushTimeoutS);
  }
  const body = [
    `Autopilot job \`${job.id}\` (${job.kind}), run \`${runId}\`. ${
      notPassed
        ? `Gate \`${job.gate}\` NOT passed on ${(pushSha?.sha ?? w.head).slice(0, 10)}: ${notPassed}`
        : `Gate \`${job.gate}\` passed on ${(pushSha?.sha ?? w.head).slice(0, 10)}.`
    }`,
    ...w.issues.map((id) => `Fixes: ${id}`),
    ...(taintLine ? [taintLine] : []),
  ].join("\n\n");
  // a private file, not one in the worktree: the session could have put a link where the runner writes
  const tmp = mkdtempSync(join(tmpdir(), "kit-pr-"));
  const bodyFile = join(tmp, "pr-body.md");
  writeFileSync(bodyFile, `${body}\n`);
  const title = w.subject || `autopilot(${job.id}): run ${runId}`;
  const cmd = render(s.pr.open, { base: s.baseBranch, branch: wt.branch, title, body_file: bodyFile });
  try {
    const m = /https?:\/\/\S+/.exec(await out(exec, shell(cmd), forgeCwd));
    if (!m) throw new Error("the pr.open command printed no URL");
    return m[0];
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Merge with the configured command, then read the merged commit from the base branch itself. The command may wait for
 * the product's own checks (one product waits for its validation verdict, ~5-15 min under load), so it gets the
 * run's remaining time like a push (at least 5 min); a fixed 300 s made that product's bugfix runs merge_failed.
 */
/**
 * A product's merge command that hands the merge to its own validator (the PR merges itself once the product's
 * checks pass, after the run's merge window) prints `KIT_MERGE_QUEUED: <who merges and when>` on stdout or stderr,
 * whatever its exit code. That is not a failed merge: the run ends `ok` / `merge_queued`, the PR stays open and its
 * issues stay `pr_open` until the product records the merge (`kit-record ... --settles <run>`).
 */
export class MergeQueued extends Error {}

const QUEUED = /^KIT_MERGE_QUEUED:[ \t]*(\S.*)$/m;

export async function mergePr(
  s: Settings,
  exec: Exec,
  wt: Worktree,
  prUrl: string,
  job: Job,
  timeoutS = 300,
  /** Where the merge command runs: an untrusted run's worktree is never its cwd (it holds the forge login). */
  forgeCwd = wt.dir,
  /**
   * The head the merge decision was made for (`security.md` rule 12): the forge merges this commit or nothing
   * (`{head}` in `pr.merge`, `KIT_PR_HEAD` for a product's own command). A command without `{head}` gets the branch
   * on the forge compared first: another head there is never merged.
   */
  head = "",
): Promise<string> {
  const strategy = job.kind === "bugfix" ? "--rebase" : "--squash";
  const merge = (st: string) =>
    shell(render(s.pr.merge, { url: prUrl, branch: wt.branch, strategy: st, head: head || null }));
  if (head && !s.pr.merge.includes("{head}")) {
    const remote = await exec(["git", "ls-remote", "origin", `refs/heads/${wt.branch}`], {
      cwd: forgeCwd,
      timeoutS: 120,
    });
    const at = remote.stdout.trim().split(/\s+/)[0] ?? "";
    if (remote.code !== 0 || at !== head)
      throw new Error(
        `the pull request branch is at ${at.slice(0, 12) || "?"}, not the decided head ${head.slice(0, 12)}`,
      );
  }
  const env = head ? { KIT_PR_HEAD: head } : undefined;
  const first = await exec(merge(strategy), { cwd: forgeCwd, timeoutS, env });
  const queued = QUEUED.exec(`${first.stdout}\n${first.stderr}`)?.[1]?.trim();
  if (queued) throw new MergeQueued(queued.slice(0, 200));
  if (first.code !== 0) {
    const why = (first.stderr || first.stdout).trim();
    // A repo that allows squash merges only must not fail every bugfix: `kit forge` reports it as
    // `merge-style-not-allowed` on any host; a product's own merge command may still print GitHub's text.
    // A missing/red required status (`status-checks-missing`) is never a style problem: squash would be refused too.
    if (
      strategy !== "--rebase" ||
      /status-checks-missing|required status check/i.test(why) ||
      !/merge-style-not-allowed|rebase merges are not allowed/i.test(why)
    )
      throw new Error(`${merge(strategy).slice(0, 3).join(" ")}: exit ${first.code}: ${why.slice(-300)}`);
    const second = await exec(merge("--squash"), { cwd: forgeCwd, timeoutS, env });
    if (second.code !== 0)
      throw new Error(
        `${merge("--squash").slice(0, 3).join(" ")}: exit ${second.code}: ${(second.stderr || second.stdout).trim().slice(-300)}`,
      );
  }
  const ref = await baseRef(s, exec, wt.dir);
  await out(exec, ["git", "checkout", "--quiet", "--detach", ref], wt.dir);
  return out(exec, ["git", "rev-parse", "HEAD"], wt.dir);
}

/** Confirm the reported merge on the freshly fetched base, even if that base has since advanced. */
export async function confirmControllerMerge(
  s: Settings,
  exec: Exec,
  dir: string,
  stdout: string,
  head: string,
): Promise<string> {
  const sha = stdout.trimEnd().split("\n").at(-1)?.trim() ?? "";
  if (!/^[0-9a-f]+$/.test(sha) || sha.length !== head.length)
    throw new Error("controller did not report a full merge SHA");
  await out(exec, ["git", "fetch", "--quiet", "origin", `refs/heads/${s.baseBranch}`], dir);
  const ancestor = await exec(["git", "merge-base", "--is-ancestor", sha, "FETCH_HEAD"], { cwd: dir });
  if (ancestor.code !== 0) throw new Error("controller merge SHA is not on the fetched base");
  const tree = (commit: string) => out(exec, ["git", "rev-parse", "--verify", `${commit}^{tree}`], dir);
  if ((await tree(sha)) !== (await tree(head))) throw new Error("controller merged tree does not match the gated tree");
  await out(exec, ["git", "checkout", "--quiet", "--detach", sha], dir);
  return sha;
}
