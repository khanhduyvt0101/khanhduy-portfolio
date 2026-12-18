/**
 * `kit doctor release [--job <id>]`: the release preflight. Everything a release needs from the MACHINE, checked in
 * seconds before anything is merged or shipped, so a missing credential, a root-owned git dir or a full disk is
 * reported as an environment problem (class `env`) instead of failing halfway through a release as a code failure.
 *
 * The autopilot runner calls it before the merge of every job that deploys (a failure leaves the PR open:
 * `preflight_failed`); the host's nightly fleet sync calls it for every product to catch drift early. Findings carry
 * the same shape as `kit doctor`; ids start with `release-`. Release contract: docs/standards/release-contract.md.
 */
import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type { KitConfig } from "../../../config/src/index.ts";
import { productKitCommand, runningPin } from "../../../gates/src/pin.ts";
import { resolveRepo } from "../forge/index.ts";
import { CLI_MAIN } from "../forge/open.ts";
import type { Finding } from "./doctor.ts";
import { pathFindings } from "./doctor-host.ts";

export interface ReleaseCheckOptions {
  root: string;
  config: KitConfig;
  product: string;
  /** Only this job's deploy command (default: every job that deploys). */
  job?: string;
  offline: boolean;
  env: Record<string, string | undefined>;
  /** Free space floor in GB for the repo and temp file systems (default `$KIT_RELEASE_MIN_FREE_GB` or 3). */
  minFreeGb?: number;
}

const GIT_TIMEOUT_MS = 30_000;

function run(cmd: string[], cwd: string, env: Record<string, string | undefined>, timeout = GIT_TIMEOUT_MS) {
  const r = spawnSync(cmd[0] ?? "", cmd.slice(1), {
    cwd,
    env: { ...env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" } as NodeJS.ProcessEnv,
    encoding: "utf8",
    timeout,
  });
  return { code: r.status ?? (r.error ? 127 : 1), out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

/** First line of an error, never a token: URLs lose their userinfo. */
const short = (text: string) =>
  (text.split("\n").find((l) => l.trim()) ?? "").replace(/\/\/[^/@\s]+@/g, "//***@").slice(0, 200);

/** `which` without a subprocess: the first executable `name` on PATH (or the path itself when it has a slash). */
export function onPath(name: string, path = process.env.PATH ?? ""): string | null {
  const can = (p: string) => {
    try {
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (name.includes("/")) return can(name) ? name : null;
  for (const dir of path.split(delimiter)) if (dir && can(join(dir, name))) return join(dir, name);
  return null;
}

const SHELL_WORDS = new Set([
  "if",
  "then",
  "else",
  "fi",
  "do",
  "done",
  "while",
  "for",
  "case",
  "esac",
  "exec",
  "!",
  "{",
  "}",
  "(",
  ")",
  "time",
  "env",
  "nice",
  "ionice",
  "timeout",
  "sudo",
  "runuser",
]);

/**
 * The tools and scripts a deploy command line needs: the first word of every `&&` / `||` / `;` / `|` segment
 * (env assignments and wrappers skipped), and the script a shell or bun runs (`bash scripts/x.sh` -> scripts/x.sh).
 * Words with `$` are left alone (the release resolves them at run time).
 */
export function commandNeeds(line: string): { tools: string[]; scripts: string[] } {
  const tools = new Set<string>();
  const scripts = new Set<string>();
  for (const segment of line.split(/&&|\|\||;|\|/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] ?? "") || SHELL_WORDS.has(words[i] ?? ""))) {
      // `timeout 600 cmd` / `nice -n 5 cmd`: skip the wrapper's own arguments too.
      const w = words[i] ?? "";
      i++;
      if (w === "timeout" || w === "nice" || w === "ionice")
        while (i < words.length && /^-|^\d/.test(words[i] ?? "")) i++;
      if (w === "runuser" || w === "sudo")
        while (i < words.length && (words[i] ?? "").startsWith("-")) i += words[i] === "-u" ? 2 : 1;
    }
    const tool = words[i];
    if (!tool || tool.includes("$") || tool.startsWith("-")) continue;
    tools.add(tool);
    const arg = words.slice(i + 1).find((w) => !w.startsWith("-"));
    if (
      arg &&
      !arg.includes("$") &&
      ["bash", "sh", "zsh", "bun", "python3", "node"].includes(tool) &&
      /\.(sh|ts|js|mjs|py)$/.test(arg)
    )
      scripts.add(arg.replace(/^["']|["']$/g, ""));
  }
  return { tools: [...tools], scripts: [...scripts] };
}

/**
 * Values a command line assigns before its command (`KIT_MAIN_CHECKOUT="${IM_MAIN_CHECKOUT:-/root/x}" bash ...`):
 * plain words, `$VAR`, `${VAR}` and `${VAR:-default}` are resolved against `env`; anything else is skipped.
 */
export function assigned(
  line: string,
  names: string[],
  env: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const m = new RegExp(`(?:^|\\s)${name}=("[^"]*"|'[^']*'|\\S+)`).exec(line);
    if (!m?.[1]) continue;
    let v = m[1].replace(/^(["'])(.*)\1$/, "$2");
    v = v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, a, def, b) => {
      const val = env[a ?? b];
      return val ? val : (def ?? "");
    });
    if (v && !v.includes("$")) out[name] = v;
  }
  return out;
}

interface DeployJob {
  id: string;
  run: string | null;
  requires: { env: string[]; tools: string[] };
}

function deployJobs(config: KitConfig, only?: string): DeployJob[] {
  const jobs = (config.autopilot?.jobs ?? []) as {
    id: string;
    deploy?: boolean | { run?: string; requires?: { env?: string[]; tools?: string[] } } | { platforms: string[] };
  }[];
  return jobs
    .filter((j) => (only ? j.id === only : !!j.deploy))
    .map((j) => {
      const d = typeof j.deploy === "object" && j.deploy && "run" in j.deploy ? j.deploy : null;
      return {
        id: j.id,
        run: d?.run ?? null,
        requires: { env: d?.requires?.env ?? [], tools: d?.requires?.tools ?? [] },
      };
    });
}

function writable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function freeGb(path: string): number | null {
  try {
    const s = statfsSync(path);
    return (Number(s.bavail) * Number(s.bsize)) / 1024 ** 3;
  } catch {
    return null;
  }
}

/** A pid file's live holder (`<pid> ...`), else null. */
function holder(path: string): number | null {
  if (!existsSync(path)) return null;
  const pid = Number.parseInt(readFileSync(path, "utf8"), 10);
  if (!(pid > 0)) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM" ? pid : null;
  }
}

export function releaseChecks(o: ReleaseCheckOptions): Finding[] {
  const f: Finding[] = [];
  const env = o.env;
  const err = (id: string, message: string, path?: string) =>
    f.push({ id, severity: "error", message, ...(path ? { path } : {}) });
  const warn = (id: string, message: string, path?: string) =>
    f.push({ id, severity: "warn", message, ...(path ? { path } : {}) });
  const info = (id: string, message: string) => f.push({ id, severity: "info", message });

  // 1. The process environment a transient unit / cron shim may lack.
  const home = env.HOME ?? "";
  if (!home || !existsSync(home))
    err(
      "release-home",
      `HOME is ${home ? `${home}, which does not exist` : "not set"} (git, gh, bun and npm read their credentials and caches there)`,
    );
  else if (!writable(home)) err("release-home", `HOME ${home} is not writable by this user`);
  const tmp = env.TMPDIR || tmpdir();
  try {
    const probe = mkdtempSync(join(tmp, "kit-release-preflight-"));
    writeFileSync(join(probe, "probe"), "ok");
    rmSync(probe, { recursive: true, force: true });
  } catch (e) {
    err(
      "release-tmp",
      `temp dir ${tmp} is not writable (${(e as NodeJS.ErrnoException).code ?? "error"}); builds and installs write there`,
    );
  }
  const floor = o.minFreeGb ?? (Number(env.KIT_RELEASE_MIN_FREE_GB) || 3);
  for (const [label, path] of [
    ["repo", o.root],
    ["temp", tmp],
  ] as const) {
    const gb = freeGb(path);
    if (gb !== null && gb < floor)
      err(
        "release-disk",
        `${gb.toFixed(1)} GB free on the ${label} file system (${path}); a release needs at least ${floor} GB`,
      );
  }

  // 2. Git: the runner commits, merges and fast-forwards; the release tags and pushes.
  const g = (...a: string[]) => run(["git", ...a], o.root, env);
  const status = g("status", "--porcelain", "--untracked-files=no");
  if (status.code !== 0) {
    if (/dubious ownership/i.test(status.err))
      err(
        "release-git-safe",
        `git refuses the checkout (dubious ownership: it belongs to another user); hand it to the user that runs releases or add it to safe.directory`,
      );
    else err("release-git", `git status failed: ${short(status.err)}`);
    return f;
  }
  for (const key of ["user.name", "user.email"]) {
    const v = g("config", "--get", key);
    if (v.code !== 0 || !v.out)
      err("release-git-identity", `git ${key} is not set for this user (commits, merges and release tags need it)`);
  }
  const common = g("rev-parse", "--path-format=absolute", "--git-common-dir").out;
  if (common) {
    const unwritable = ["objects", "refs/heads", "worktrees", "."]
      .map((p) => join(common, p))
      .filter((p) => existsSync(p) && !writable(p));
    if (unwritable.length)
      err(
        "release-git-writable",
        `not writable by this user: ${unwritable.join(", ")} (a fetch, worktree or commit fails; chown the git dir to the repo owner)`,
      );
  }

  // 3. Credentials, checked against the real remote (no prompt; output never printed).
  if (!o.offline) {
    const remote = g("ls-remote", "--exit-code", "--heads", "origin", "HEAD");
    // exit 2 = reachable, no such ref (fine); anything else = no access.
    if (remote.code !== 0 && remote.code !== 2)
      err(
        "release-origin",
        `cannot read origin with this user's git credentials: ${short(remote.err) || `exit ${remote.code}`}`,
      );
    const pr = (o.config.autopilot as { pr?: { open?: string; merge?: string } } | undefined)?.pr ?? {};
    // Unset PR commands = `kit forge` (autopilot defaults); a product's own commands are checked for `gh` only.
    const cmds = [pr.open ?? "kit forge", pr.merge ?? "kit forge"];
    const ghCheck = () => {
      if (!onPath("gh", env.PATH)) err("release-gh", "gh is not on PATH (the runner opens and merges PRs with it)");
      else {
        const auth = run(["gh", "auth", "token"], o.root, env, 15_000);
        if (auth.code !== 0 || !auth.out) err("release-gh", "gh has no login for this user (gh auth status)");
      }
    };
    if (cmds.some((c) => /\bforge\s+pr\b|^kit forge$/.test(c))) {
      const origin = g("remote", "get-url", "origin").out;
      let kind: string | null = null;
      try {
        kind = resolveRepo(origin, o.config.forge ?? {}, env).kind;
      } catch {
        kind = null; // a local-path origin has no forge to log in to
      }
      if (kind === "github") ghCheck();
      else if (kind === "forgejo") {
        const auth = run([process.execPath, CLI_MAIN, "forge", "auth", "--dir", o.root, "--json"], o.root, env, 30_000);
        if (auth.code !== 0) {
          let reason = "";
          try {
            reason = String((JSON.parse(auth.out) as { reason?: string }).reason ?? "");
          } catch {}
          err("release-forge", `kit forge auth failed: ${short(reason || auth.err) || `exit ${auth.code}`}`);
        }
      }
    } else if (cmds.some((c) => /\bgh\b/.test(c))) ghCheck();
  }

  // 4. What the deploy commands run.
  const jobs = deployJobs(o.config, o.job);
  if (o.job && !jobs.length) warn("release-job", `job ${o.job} does not deploy (no deploy in kit.config.ts)`);
  for (const job of jobs) {
    // the command as the release frame runs it: runner/CLI Kit files mapped into the pin (thin vendoring)
    const pin = runningPin();
    const run = job.run && pin ? productKitCommand(job.run, pin, o.root) : job.run;
    const needs = run ? commandNeeds(run) : { tools: ["bun"], scripts: [] };
    const tools = [...new Set(["git", "bun", ...needs.tools, ...job.requires.tools])];
    const missing = tools.filter(
      (t) => !(t.includes("/") ? existsSync(isAbsolute(t) ? t : resolve(o.root, t)) : onPath(t, env.PATH)),
    );
    if (missing.length)
      err(
        "release-tools",
        `job ${job.id}: not on PATH for this user: ${missing.join(", ")} (PATH=${env.PATH ?? "(unset)"})`,
      );
    for (const script of needs.scripts) {
      const p = isAbsolute(script) ? script : resolve(o.root, script);
      if (!existsSync(p))
        err("release-script", `job ${job.id}: the deploy command runs ${script}, which does not exist`, script);
    }
    const unset = job.requires.env.filter((k) => !env[k]);
    if (unset.length)
      err(
        "release-env",
        `job ${job.id}: release environment lacks ${unset.join(", ")} (names only; set them in the runner env file)`,
      );
    if (job.run?.includes("from-main-checkout.sh"))
      mainCheckout(o, { ...env, ...assigned(job.run, ["KIT_MAIN_CHECKOUT", "KIT_MAIN_BRANCH"], env) }, f);
  }

  // 5. Another release of the product holding the lock is not an error: the runner waits for it (merge freeze).
  const state =
    env.KIT_AUTOPILOT_STATE ||
    (o.config.autopilot as { stateDir?: string } | undefined)?.stateDir ||
    join(homedir(), ".local", "state", "kit-autopilot");
  const lock = join(state, "locks", `${o.product}._release.pid`);
  const pid = holder(lock);
  if (pid) info("release-lock", `a release of ${o.product} is going (pid ${pid}); merges wait for it`);
  else if (existsSync(lock) && !writable(lock))
    err(
      "release-lock",
      `stale release lock ${lock} is not writable by this user (the next release cannot take it over)`,
    );
  // cli.md 13: PATH commands from git checkouts, backup copies on PATH (warnings).
  f.push(...pathFindings(env.PATH));
  return f;
}

/** from-main-checkout.sh fast-forwards the product's main checkout: it must be on the base branch and clean. */
function mainCheckout(o: ReleaseCheckOptions, env: Record<string, string | undefined>, f: Finding[]) {
  const branch = env.KIT_MAIN_BRANCH || "main";
  const list = run(["git", "worktree", "list", "--porcelain"], o.root, env).out;
  let main = env.KIT_MAIN_CHECKOUT || "";
  if (!main) {
    let wt = "";
    for (const line of list.split("\n")) {
      if (line.startsWith("worktree ")) wt = line.slice(9);
      if (line === `branch refs/heads/${branch}` && !main) main = wt;
    }
  }
  if (!main) main = env.KIT_REPO_DIR || o.root;
  const g = (...a: string[]) => run(["git", ...a], main, env);
  const head = g("symbolic-ref", "-q", "--short", "HEAD").out;
  if (head !== branch) {
    f.push({
      id: "release-main-checkout",
      severity: "error",
      path: main,
      message: `the release checkout is on ${head || "a detached HEAD"}, not ${branch} (from-main-checkout.sh exits 3)`,
    });
    return;
  }
  const dirty = g("status", "--porcelain", "--untracked-files=no").out;
  if (dirty)
    f.push({
      id: "release-main-checkout",
      severity: "error",
      path: main,
      message: `the release checkout has uncommitted changes to tracked files (${dirty
        .split("\n")
        .slice(0, 3)
        .map((l) => l.slice(3))
        .join(", ")}); from-main-checkout.sh exits 3`,
    });
  const ahead = g("rev-list", "--count", `origin/${branch}..HEAD`).out;
  if (Number(ahead) > 0)
    f.push({
      id: "release-main-checkout",
      severity: "error",
      path: main,
      message: `the release checkout has ${ahead} local commit(s) not on origin/${branch}: it cannot fast-forward`,
    });
}
