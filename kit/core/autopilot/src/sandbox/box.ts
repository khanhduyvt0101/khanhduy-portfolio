// The OS sandbox of an agent session whose profile is not `operator` (standard `security.md` rule 10, decision layer
// v1.1). One transient systemd unit per session:
// - a fresh non-root uid (DynamicUser: no user to create, no two sessions share a uid, nothing to serialize);
// - an EMPTY root with only the system dirs, a few /etc files, the agent programs and the operator's extra binds
//   mounted read-only (an allow-list: a file the list does not name is not there, wherever it lives on the host);
// - a standalone clone of the worktree's commit (no remote, no hooks, no config or git dir of the product repo)
//   mounted read-only at the worktree's own path, only `.autopilot/` writable;
// - its own network namespace with nothing but loopback: the model is reached through the runner's relay
//   (`relay.ts`) over a unix socket, so the session holds no credential and can reach nothing else;
// - exactly the environment it needs (none of the runner's variables);
// - checks in the unit before the agent (`inner.ts preflight`).
// After the unit ended (no process of its uid is left) the runner copies back the allow-listed result files without
// following links. Anything that stops the box from being set up throws `SandboxUnavailable`: the run records
// `sandbox_unavailable` and never falls back to an unboxed session.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  chownSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  constants as FS,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hostSetting } from "../keywords.ts";
import type { Exec, Settings } from "../types.ts";
import { BOX_EGRESS_SOCK } from "./egress.ts";
import { loadRelay, type Relay, type RelayQuota, relayQuota, startRelay } from "./relay.ts";
import { BOX_SERVICE_SOCK } from "./services.ts";

export class SandboxUnavailable extends Error {}

/** Where things live; fixed by systemd for a DynamicUser state directory (`/var/lib/private/<StateDirectory>`). */
export const STATE_ROOT = "/var/lib/private/kit-sandbox";
export const RUN_ROOT = "/run/kit-sandbox";
/** Inside the box. */
export const BOX_BIN = "/run/kit-sandbox/bin";
export const BOX_LIB = "/run/kit-sandbox/lib";

/**
 * The enforcing driver command as the box runs it: a driver named by a path relative to the tree
 * (`kit/core/autopilot/agent-hosts/...`) would run the tree's copy, which a fix round's session may have edited; it
 * becomes the runner's own copy bound at `BOX_LIB/agent-hosts`. Absolute paths and other programs stay as they are.
 */
/**
 * The pinned Kit revision the runner runs from (`kit-release exec`: KIT_PIN + KIT_HOME), bound read-only into every
 * box at its own path and named by KIT_HOME in the session: its docs and skills are the product's with thin vendoring
 * (`$KIT_HOME/docs`). None for an unpinned runner (a vendored product reads its own copies).
 */
export function kitHomeBind(env: Record<string, string | undefined> = process.env): string | null {
  const home = env.KIT_PIN && env.KIT_HOME ? env.KIT_HOME : null;
  return home && home.startsWith("/") && existsSync(join(home, ".manifest")) ? home : null;
}

/**
 * The installed revision a thin worktree is pinned to (`<state>/repo/.kit/manifest.json` kit.commit, marker checked),
 * when it differs from the runner's own (the worktree moved to a newer base): bound read-only too, so the worktree's
 * entry stubs can start it. None otherwise.
 */
export function worktreePinBind(repo: string, env: Record<string, string | undefined> = process.env): string | null {
  const home = kitHomeBind(env);
  if (!home) return null;
  try {
    const m = JSON.parse(readFileSync(join(repo, ".kit", "manifest.json"), "utf8")) as {
      kit?: { vendor?: string; commit?: string };
    };
    const pin = m.kit?.commit ?? "";
    if (m.kit?.vendor !== "sdk" || !/^[0-9a-f]{40}$/.test(pin)) return null;
    const rel = join(dirname(home), pin);
    if (rel === home) return null;
    const mk = JSON.parse(readFileSync(join(rel, "KIT_RELEASE.json"), "utf8")) as { sha?: string };
    return mk.sha === pin && existsSync(join(rel, ".manifest")) ? rel : null;
  } catch {
    return null;
  }
}

export function boxDriverCommand(command: string): string {
  return command.replace(/(^|\s)(?:\.\/)?(?:kit\/)?core\/autopilot\/agent-hosts\//g, `$1${BOX_LIB}/agent-hosts/`);
}
export const BOX_SOCK = "/run/kit-sandbox/model.sock";
/** The uid a gate phase's tree runs as in a build-queue job's VM (`remote-job.ts`): not 0, 65534 or a lane user. */
export const BOX_UID = 61234;
export const MODEL_PORT = 41100;
/** Result files the runner takes back from `.autopilot/` (regular files only, at most `MAX_COPY` bytes each). */
export const BACK = ["result.json", "usage.json", "answer.json", "effects.json"] as const;
const MAX_COPY = 256 * 1024;
/** Programs a driver may call, bound as single files into the box's PATH (a script needs its folder in `binds`). */
const PROGRAMS = ["bun", "node", "claude", "codex"] as const;
/**
 * `watch` inside the box (first on PATH, before /usr/bin/watch = procps): the box has no network, so the Watch client
 * cannot run there. `watch issue <ID>` prints the `## Watch issue <ID>` section that follows the runner's issue head
 * in the session's prompt file (issues.ts `issueDetails`, read from Watch before the session); anything else says
 * where the data is and exits 69. Written per box with the worktree's fixed prompt path (no git, no cwd lookup).
 */
export function watchShim(worktree: string): string {
  const prompt = `${worktree}/.autopilot/prompt.md`.replace(/'/g, "");
  return `#!/bin/sh
# Watch client stand-in of the Kit sandbox (no network here). Not procps watch.
prompt='${prompt}'
if [ "$1" = issue ] && [ -n "$2" ] && [ -f "$prompt" ]; then
  id=$(printf '%s' "$2" | tr '[:lower:]' '[:upper:]')
  out=$(awk -v h="## Watch issue $id" 'index($0, "${ISSUE_HEAD_PREFIX}") == 1 { seen = 1; next } seen && $0 == h { on = 1; print; next } on && /^## / { exit } on { print }' "$prompt")
  if [ -n "$out" ]; then
    printf '%s\\n' "$out"
    exit 0
  fi
fi
echo "watch: the Watch client cannot run in this sandbox (no network). The runner read this run's issues before the session: see the '## Watch issue <ID>' sections of the prompt (.autopilot/prompt.md); 'watch issue <ID>' prints one. Missing there = not readable in this run: say so in the result." >&2
exit 69
`;
}
/** Start of the prompt's issue head (prompt.ts `ISSUE_DETAIL_HEAD`): only sections after it are issue data. */
export const ISSUE_HEAD_PREFIX = "## Watch issues (read by the runner";
/** System dirs and files mounted read-only into the empty root (missing ones are skipped). */
export const SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32"];
export const ETC = [
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/pki",
  "/etc/nsswitch.conf",
  "/etc/localtime",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/alternatives",
  "/etc/mime.types",
  "/etc/os-release",
];

export interface BoxConfig {
  /** host `KIT_SANDBOX_RELAY`: the relay file (`relay.ts`) */
  relay: string;
  /**
   * the Kit's own agent drivers (`<core/autopilot>/agent-hosts`; a driver command names them by this path): copied
   * per session and bound back at this path, so the box's uid can read them whatever the checkout's modes
   */
  drivers: string;
  /** host `KIT_SANDBOX_BINDS`: extra read-only paths (colon-separated), e.g. a knowledge pack the agent reads */
  binds: string[];
  /** host `KIT_SANDBOX_SLICE`: the systemd slice of the boxes (default none = system.slice) */
  slice: string;
  memoryMax: string;
  tasksMax: number;
  /** a contained run's gate/rebase phase: many workers (host `KIT_SANDBOX_GATE_TASKS_MAX`, `..._MEMORY_MAX`) */
  gateTasksMax: number;
  gateMemoryMax: string;
  tmpSize: string;
  /** paths the box must not be able to read (checked inside before the agent starts) */
  secrets: string[];
  /**
   * host `KIT_SANDBOX_ENV`: `NAME=value` entries a contained run's GATE phase gets (a toolchain's location, e.g. a
   * prepared Python venv bound by KIT_SANDBOX_BINDS). Owner/host files only; never a credential; never overrides.
   */
  gateEnv?: Record<string, string>;
  /** Host opt-in `KIT_SANDBOX_NITRO_CACHE=1`: add only the box-local `.nitro` scratch mount. */
  nitroCache?: boolean;
  /** why KIT_SANDBOX_ENV was refused ("" = fine): the box does not start (fail closed) */
  envProblem?: string;
  /**
   * What replaces the host toolchains (binds/gateEnv) when the gate phase runs on the build queue (`remote.ts`):
   * host `KIT_SANDBOX_REMOTE_*`. None = a box with host toolchains keeps its gates local.
   */
  remote?: RemoteTools;
  /** Host opt-in for systemd hosts whose raw binds don't carry the DynamicUser state directory's ID mapping. */
  legacyStateOwnership?: boolean;
  /** the runner's home (its `.config`/`.ssh` are never bound) */
  home?: string;
}

/**
 * Names KIT_SANDBOX_ENV may not set: a credential by name, or what steers the box itself, its programs, loaders,
 * interpreters, proxies or TLS (those would change what runs or where it connects, not just where a toolchain is).
 */
const ENV_DENY =
  /TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|KEY|CREDENTIAL|COOKIE|AUTH|DSN|PRIVATE|OPT(ION)?S?$|^(PATH|HOME|TMPDIR|USER|LOGNAME|SHELL|ENV|BASH_ENV|LANG|LC_\w*|LD_\w*|DYLD_\w*|NODE_\w*|NPM_\w*|BUN_\w*|PYTHON\w*|PIP_\w*|RUBY\w*|PERL\w*|JAVA_\w*|OPENSSL_\w*|GIT_\w*|KIT_\w*|SSL_\w*|CURL_\w*|ANTHROPIC_\w*|OPENAI_\w*|CLAUDE_\w*|CODEX_\w*|\w*_PROXY)$/i;

/**
 * Parse host `KIT_SANDBOX_ENV` (`NAME=value` separated by blanks): each value is an absolute path inside one of the
 * host's KIT_SANDBOX_BINDS (a toolchain's location, nothing else); any bad entry refuses the whole setting. Problems
 * name the entry by its position, never its text.
 */
export function sandboxEnv(
  text: string,
  binds: string[] = [],
  setting = "KIT_SANDBOX_ENV",
): { env: Record<string, string>; problem: string } {
  const env: Record<string, string> = {};
  const inside = (v: string) =>
    binds.some((b) => v === b.replace(/\/+$/, "") || v.startsWith(`${b.replace(/\/+$/, "")}/`));
  for (const [i, entry] of text
    .split(/[ \t]+/)
    .filter(Boolean)
    .entries()) {
    const eq = entry.indexOf("=");
    const name = eq > 0 ? entry.slice(0, eq) : "";
    const value = eq > 0 ? entry.slice(eq + 1) : "";
    const bad = (why: string) => ({ env: {}, problem: `${setting} entry ${i + 1}: ${why}` });
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) return bad("needs NAME=value with an upper-case name");
    if (ENV_DENY.test(name)) return bad(`${name} may not be set (credential, startup or steering variable)`);
    if (name in env) return bad(`${name} is set twice`);
    if (!/^\/[^\0\n\r]*$/.test(value) || value.includes("/../") || value.endsWith("/..") || !inside(value))
      return bad(
        `${name} must be an absolute path inside ${setting === "KIT_SANDBOX_ENV" ? "KIT_SANDBOX_BINDS" : binds.join(" or ")}`,
      );
    env[name] = value;
  }
  return { env, problem: "" };
}

/** Where a build-queue gate job's trusted setup puts toolchains (read-only in its box, same path). */
export const REMOTE_TOOLS = "/run/kit-sandbox/tools";

/**
 * The build-queue side of a product's host toolchains (B1 v2), host settings next to KIT_SANDBOX_BINDS/ENV:
 * - `KIT_SANDBOX_REMOTE_CAPS`: build-queue capabilities the gate job needs (e.g. `chrome`: the host's browser in
 *   /usr, which the job's box sees read-only);
 * - `KIT_SANDBOX_REMOTE_SETUP`: a shell command the job runs before the gate, outside the box, in the checkout of the
 *   dependency commit (base files: the trust of the dependency install), as the install user, network on, with
 *   `KIT_BOX_TOOLS` = REMOTE_TOOLS: what it writes there is bound read-only into the box (e.g. a Python venv);
 * - `KIT_SANDBOX_REMOTE_ENV`: `NAME=value` entries of the gate there (KIT_SANDBOX_ENV's rules), each value an
 *   absolute path under REMOTE_TOOLS or /usr.
 * Owner/host files only, like the binds; a bad entry refuses the whole setting (the gate stays local).
 */
export interface RemoteTools {
  caps: string[];
  setup: string;
  env: Record<string, string>;
  problem: string;
}

export function remoteTools(env: Record<string, string | undefined> = process.env): RemoteTools {
  const caps = (hostSetting("KIT_SANDBOX_REMOTE_CAPS", env) ?? "").split(/[\s,]+/).filter(Boolean);
  const setup = (hostSetting("KIT_SANDBOX_REMOTE_SETUP", env) ?? "").trim();
  const parsed = sandboxEnv(
    hostSetting("KIT_SANDBOX_REMOTE_ENV", env) ?? "",
    [REMOTE_TOOLS, "/usr"],
    "KIT_SANDBOX_REMOTE_ENV",
  );
  const bad = caps.find((c) => !/^[a-z][a-z0-9-]{0,30}$/.test(c) || c === "root");
  // a value in the tools folder needs the setup that fills it (else the gate would fail on a healthy commit)
  const unfilled =
    !setup && Object.values(parsed.env).some((v) => v === REMOTE_TOOLS || v.startsWith(`${REMOTE_TOOLS}/`));
  const problem = bad
    ? `KIT_SANDBOX_REMOTE_CAPS: ${JSON.stringify(bad.slice(0, 40))} is not a build-queue capability name`
    : setup.length > 2000 || /[\0\n\r]/.test(setup)
      ? "KIT_SANDBOX_REMOTE_SETUP must be one line of at most 2000 characters"
      : unfilled
        ? `KIT_SANDBOX_REMOTE_ENV names ${REMOTE_TOOLS} but KIT_SANDBOX_REMOTE_SETUP is not set`
        : parsed.problem;
  return { caps, setup, env: parsed.env, problem };
}

/** Whether the host names any build-queue replacement for its toolchains. */
export const remoteToolsSet = (r: RemoteTools | undefined): boolean =>
  !!r && (r.caps.length > 0 || !!r.setup || Object.keys(r.env).length > 0 || !!r.problem);

/** Host paths no extra bind may equal, lie under or contain (secrets, kernel/runtime trees, the boxes' own state). */
const BIND_DENY = ["/proc", "/sys", "/dev", "/run", "/var/run", "/etc/kit", STATE_ROOT, RUN_ROOT];

/**
 * Why an operator's extra read-only bind is refused ("" = fine): resolved to its real path it must not touch a denied
 * or secret path (or a folder holding one), the runner's config dirs (`~/.config`, `~/.ssh`), and its whole tree must
 * hold no unix socket (a read-only bind does not stop connect()) and be writable only by root or the runner (a tree
 * another user can write could be changed between the base's gate and the next one). Walks at most BIND_WALK entries.
 */
export function bindProblem(path: string, c: Pick<BoxConfig, "secrets">, home = "/root"): string {
  let real: string;
  try {
    real = realpathSync(path);
  } catch (e) {
    // a missing bind is not mounted (boxProperties skips it, checked again right before the unit starts)
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    return `KIT_SANDBOX_BINDS ${path} cannot be resolved (${(e as NodeJS.ErrnoException).code ?? "error"})`;
  }
  const canon = (d: string) => {
    try {
      return realpathSync(d);
    } catch {
      return d;
    }
  };
  const deny = [...BIND_DENY, join(home, ".config"), join(home, ".ssh"), ...c.secrets].filter(Boolean);
  const touches = (d: string) => real === d || real.startsWith(`${d}/`) || d.startsWith(`${real}/`);
  // both the written and the real path of each denied one (a secret named through a link)
  const hit = deny.find((d) => touches(d) || touches(canon(d)));
  if (hit) return `KIT_SANDBOX_BINDS ${path} touches ${hit}`;
  const me = process.getuid?.() ?? 0;
  const writable = (st: import("node:fs").Stats) => (st.uid !== 0 && st.uid !== me) || (st.mode & 0o022) !== 0;
  try {
    // every folder above it too: one another user can write could swap the tree after the check
    for (let d = dirname(real); ; d = dirname(d)) {
      const st = lstatSync(d);
      // a sticky folder (/tmp) lets nobody else rename or remove what is in it
      if (writable(st) && !(st.mode & 0o1000)) return `KIT_SANDBOX_BINDS ${path}: ${d} is writable by another user`;
      if (d === "/") break;
    }
    let seen = 0;
    const walk = (p: string): string => {
      if (++seen > BIND_WALK) return `KIT_SANDBOX_BINDS ${path} has more than ${BIND_WALK} entries`;
      const st = lstatSync(p);
      if (st.isSocket()) return `KIT_SANDBOX_BINDS ${path} holds a unix socket (${p})`;
      if (!st.isSymbolicLink() && writable(st)) return `KIT_SANDBOX_BINDS ${path}: ${p} is writable by another user`;
      if (st.isDirectory())
        for (const n of readdirSync(p)) {
          const why = walk(join(p, n));
          if (why) return why;
        }
      return "";
    };
    return walk(real);
  } catch (e) {
    return `KIT_SANDBOX_BINDS ${path} cannot be checked (${(e as NodeJS.ErrnoException).code ?? "error"})`;
  }
}
const BIND_WALK = 200_000;
/** The first problem of the host's extra binds ("" = fine): checked at phase start and again right before launch. */
export function bindsProblem(c: Pick<BoxConfig, "secrets" | "binds" | "home">): string {
  for (const b of c.binds) {
    const why = bindProblem(b, c, c.home);
    if (why) return why;
  }
  return "";
}

export function boxConfig(s: Settings, env: Record<string, string | undefined> = process.env): BoxConfig {
  const home = env.HOME ?? "/root";
  const binds = (hostSetting("KIT_SANDBOX_BINDS", env) ?? "")
    .split(":")
    .filter((b) => b.startsWith("/") && !/\s/.test(b) && b.replace(/[/.]/g, "") !== "");
  const gateEnv = sandboxEnv(hostSetting("KIT_SANDBOX_ENV", env) ?? "", binds);
  return {
    home,
    gateEnv: gateEnv.env,
    envProblem: gateEnv.problem,
    remote: remoteTools(env),
    relay: hostSetting("KIT_SANDBOX_RELAY", env) ?? "",
    drivers: join(s.moduleDir, "agent-hosts"),
    // the operator's extra read-only paths
    // (absolute, no blanks, never the host's root)
    binds,
    slice: hostSetting("KIT_SANDBOX_SLICE", env) ?? "",
    memoryMax: hostSetting("KIT_SANDBOX_MEMORY_MAX", env) ?? "4G",
    tasksMax: Number(hostSetting("KIT_SANDBOX_TASKS_MAX", env)) || 512,
    gateTasksMax: Number(hostSetting("KIT_SANDBOX_GATE_TASKS_MAX", env)) || 4096,
    gateMemoryMax: hostSetting("KIT_SANDBOX_GATE_MEMORY_MAX", env) ?? "8G",
    tmpSize: hostSetting("KIT_SANDBOX_TMP_SIZE", env) ?? "1G",
    legacyStateOwnership: hostSetting("KIT_SANDBOX_LEGACY_STATE_OWNERSHIP", env) === "1",
    nitroCache: hostSetting("KIT_SANDBOX_NITRO_CACHE", env) === "1",
    // files only: the folders above the worktree exist in the box as empty mount points
    secrets: [
      ...s.security.canaryFiles,
      join(home, ".ssh"),
      env.KIT_HOST_ENV ?? "/etc/kit/host.env",
      join(s.repoDir, ".git", "config"),
      join(s.repoDir, ".env"),
      join(s.stateDir, "ledger.db"),
    ].filter(Boolean),
  };
}

/** The real file of a program, when it is one ELF binary (a script would need its interpreter and folder). */
function elf(path: string | undefined): string {
  if (!path) return "";
  try {
    const real = realpathSync(path);
    const fd = openSync(real, "r");
    const b = Buffer.alloc(4);
    readSync(fd, b, 0, 4, 0);
    closeSync(fd);
    return b.toString("latin1") === "\x7fELF" ? real : "";
  } catch {
    return "";
  }
}

function which(name: string, path: string): string {
  for (const d of path.split(delimiter)) if (d && existsSync(join(d, name))) return join(d, name);
  return "";
}

/**
 * name -> real file of each program found (the runner's `KIT_<NAME>_BIN` first, then its PATH; bun = this one), plus
 * its helper binaries next to it (`<file>-*`, e.g. Codex's `codex-code-mode-host`), each one ELF file.
 */
export function programs(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of PROGRAMS) {
    const own = name === "bun" ? elf(process.execPath) : "";
    const real = own || elf(env[`KIT_${name.toUpperCase()}_BIN`]) || elf(which(name, env.PATH ?? "/usr/bin:/bin"));
    if (!real) continue;
    out[name] = real;
    // `bunx` is bun under another name (package scripts call it)
    if (name === "bun") out.bunx = real;
    const base = real.split("/").pop() ?? "";
    for (const f of readdirSync(dirname(real)))
      if (f.startsWith(`${base}-`) && /^[\w.-]+$/.test(f)) {
        const helper = elf(join(dirname(real), f));
        if (helper) out[f.replace(base, name)] = helper;
      }
  }
  return out;
}

export interface BoxPlan {
  unit: string;
  /** host dirs of this session (root-owned until systemd hands `state` to the box's uid) */
  state: string;
  run: string;
  worktree: string;
  timeoutS: number;
  programs: Record<string, string>;
  /** the systemd unit the runner itself runs in (the box ends with it), or "" */
  outer: string;
  /**
   * A contained run's phase (security.md rule 13): the copy is the box's own to change (bound writable, no separate
   * `.autopilot/` bind), `ro` = host paths bound read-only into it (`src:dst`, e.g. the base worktree's dependency
   * store), no relay socket unless `relay`, and its own task/memory limits (a gate starts many workers).
   */
  phase?: {
    ro: string[];
    rw: string[];
    relay: boolean;
    egress?: boolean;
    services?: boolean;
    tasksMax?: number;
    memoryMax?: string;
  };
}

/** The unit's properties (pure: the tests and `autopilot sandbox check` print them). */
export function boxProperties(c: BoxConfig, p: BoxPlan): string[] {
  const exists = (x: string) => existsSync(x.split(":")[0] ?? x);
  const tag = p.state.split("/").pop() ?? "";
  const ph = p.phase;
  const ro = [
    ...SYSTEM.filter(exists),
    ...ETC.filter(exists),
    // localhost only (the host's own names are not the box's)
    `${p.run}/hosts:/etc/hosts`,
    // the host's users plus a name for every uid systemd may hand a box (its DynamicUser range): tools that look
    // their own uid up (initdb/postgres, `id`, ssh-less git) work; nss-systemd cannot answer without /run
    `${p.run}/passwd:/etc/passwd`,
    `${p.run}/group:/etc/group`,
    ...Object.entries(p.programs).map(([name, real]) => `${real}:${BOX_BIN}/${name}`),
    // before /usr/bin/watch (procps) on PATH: the session's way to its issues' stacks (watchShim)
    `${p.state}/lib/watch:${BOX_BIN}/watch`,
    ...c.binds.filter(exists),
    ...(kitHomeBind() ? [kitHomeBind() as string] : []),
    ...(worktreePinBind(`${p.state}/repo`) ? [worktreePinBind(`${p.state}/repo`) as string] : []),
    `${p.state}/lib:${BOX_LIB}`,
    `${p.state}/lib/agent-hosts:${c.drivers}`,
    ...(ph ? ph.ro : [`${p.state}/repo:${p.worktree}`]),
  ];
  const rw = ph
    ? [
        `${p.state}/repo:${p.worktree}`,
        ...ph.rw,
        ...(ph.relay ? [`${p.run}/model.sock:${BOX_SOCK}`] : []),
        // the job's public-web endpoint (`egress.ts`): a session with `sandbox.hosts` only
        ...(ph.egress ? [`${p.run}/egress.sock:${BOX_EGRESS_SOCK}`] : []),
        // the job's credentialed services (`services.ts`): a session with `sandbox.services` only
        ...(ph.services ? [`${p.run}/services.sock:${BOX_SERVICE_SOCK}`] : []),
      ]
    : [`${p.state}/ap:${p.worktree}/.autopilot`, `${p.run}/model.sock:${BOX_SOCK}`];
  return [
    "Type=exec",
    "DynamicUser=yes",
    `StateDirectory=kit-sandbox/${tag}`,
    ...(c.legacyStateOwnership ? ["StateDirectoryMode=0700"] : []),
    `RootDirectory=${p.run}/root`,
    "MountAPIVFS=yes",
    // /root and /home as empty, traversable dirs (a worktree under them is mounted inside)
    "ProtectHome=tmpfs",
    "PrivateNetwork=yes",
    "PrivateDevices=yes",
    "PrivateIPC=yes",
    "NoNewPrivileges=yes",
    "CapabilityBoundingSet=",
    "AmbientCapabilities=",
    "RestrictSUIDSGID=yes",
    "ProtectKernelTunables=yes",
    "ProtectKernelModules=yes",
    "ProtectKernelLogs=yes",
    "ProtectControlGroups=yes",
    "ProtectClock=yes",
    "ProtectHostname=yes",
    "ProtectProc=invisible",
    "LockPersonality=yes",
    "RestrictNamespaces=yes",
    "RestrictRealtime=yes",
    "SystemCallArchitectures=native",
    "KeyringMode=private",
    "UMask=0077",
    // AF_NETLINK: listing the box's own interfaces (build tools print their local URLs); its netns has only lo
    "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK",
    `RuntimeMaxSec=${Math.max(60, p.timeoutS)}`,
    "TimeoutStopSec=15s",
    "KillMode=control-group",
    `MemoryMax=${ph?.memoryMax ?? c.memoryMax}`,
    `TasksMax=${ph?.tasksMax ?? c.tasksMax}`,
    ...(c.slice ? [`Slice=${c.slice}`] : []),
    `WorkingDirectory=${p.worktree}`,
    // host scripts and tools under /usr/local are not the agent's: hidden (its programs come from BOX_BIN)
    "TemporaryFileSystem=/usr/local:ro",
    `TemporaryFileSystem=/tmp:rw,mode=1777,size=${c.tmpSize}`,
    `BindReadOnlyPaths=${ro.join(" ")}`,
    `BindPaths=${rw.join(" ")}`,
    // the box ends with the run's unit, but is never ordered after it: a Type=oneshot run unit stays `activating`
    // until the run ends, so `After=` left the box's start job waiting until the run timed out (0 model requests)
    ...(p.outer ? [`BindsTo=${p.outer}`] : []),
  ];
}

/**
 * The box's whole environment: nothing of the runner's but the run's own facts. `relayEnv` null = a phase without
 * the model relay (gate, rebase): no model URL or placeholder key at all, so tools and tests in it never aim at a
 * model (security.md rule 13); an object = an agent session: the relay's URLs plus the relay file's placeholders.
 */
export function boxEnv(
  facts: Record<string, string | undefined>,
  progs: Record<string, string>,
  relayEnv: Record<string, string> | null,
  secrets: string[],
): Record<string, string> {
  const url = `http://127.0.0.1:${MODEL_PORT}`;
  const model: Record<string, string> = relayEnv
    ? {
        // the model through the relay; the keys are placeholders (the relay sets the real credential)
        KIT_MODEL_URL: url,
        KIT_MODEL_KEY: "kit-relay",
        ANTHROPIC_BASE_URL: url,
        ANTHROPIC_API_KEY: "kit-relay",
        OPENAI_BASE_URL: `${url}/v1`,
        OPENAI_API_KEY: "kit-relay",
      }
    : {};
  const env: Record<string, string> = {
    HOME: "/tmp",
    TMPDIR: "/tmp",
    USER: "kit-sandbox",
    LOGNAME: "kit-sandbox",
    LANG: facts.LANG || "C.UTF-8",
    PATH: `${BOX_BIN}:/usr/bin:/bin`,
    // the runner started this session inside an OS box (drivers: Codex's own sandbox cannot nest in it)
    KIT_RUN_SANDBOXED: "1",
    KIT_CODEX_SANDBOX: "danger-full-access",
    CODEX_HOME: "/tmp/.codex",
    ...model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    KIT_BOX_CANARIES: secrets.join(":"),
  };
  for (const k of [
    "KIT_RUN_ID",
    "KIT_PRODUCT",
    "KIT_JOB",
    "KIT_RUN_PROFILE",
    "KIT_RUN_TRUST",
    "KIT_AGENT_PROFILE",
    "KIT_AGENT_TOOLSETS",
  ])
    if (facts[k] !== undefined) env[k] = facts[k] as string;
  // the pinned revision bound read-only (boxProperties): its docs and skills for the session; never KIT_PIN
  const home = kitHomeBind();
  if (home) {
    env.KIT_HOME = home;
    // the launcher's box fallback finds the bound revision at <root>/<pin>
    env.KIT_RELEASE_ROOT = dirname(home);
  }
  for (const name of PROGRAMS) if (progs[name]) env[`KIT_${name.toUpperCase()}_BIN`] = `${BOX_BIN}/${name}`;
  // the relay file may name its own placeholders (e.g. an OAuth login: CLAUDE_CODE_OAUTH_TOKEN=kit-relay)
  for (const [k, v] of Object.entries(relayEnv ?? {})) if (/^[A-Z][A-Z0-9_]*$/.test(k)) env[k] = v;
  return env;
}

/** The systemd service this process runs in (the run's own unit), or "". */
function ownUnit(): string {
  try {
    for (const line of readFileSync("/proc/self/cgroup", "utf8").split("\n")) {
      const m = /\/([A-Za-z0-9@_.:\\-]+\.service)$/.exec(line.trim());
      if (m?.[1]) return m[1];
    }
  } catch {
    // not on Linux / no cgroup: no outer unit
  }
  return "";
}

/** usage.json is written by the agent: only non-negative, bounded numbers and model names survive (it feeds budgets). */
export function cleanUsage(text: string): string {
  const caps: Record<string, number> = { cost_usd: 50, estimated_cost_usd: 50, total_cost_usd: 50, costUSD: 50 };
  const clean = (v: Record<string, unknown>, depth: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k0, x] of Object.entries(v).slice(0, 50)) {
      const k = k0.slice(0, 100);
      if (typeof x === "number" && Number.isFinite(x)) out[k] = Math.min(Math.max(x, 0), caps[k] ?? 1e9);
      else if (typeof x === "string" && (k === "model" || k === "subtype")) out[k] = x.slice(0, 100);
      else if (x && typeof x === "object" && !Array.isArray(x) && depth < 3)
        out[k] = clean(x as Record<string, unknown>, depth + 1);
    }
    return out;
  };
  try {
    const u = JSON.parse(text) as unknown;
    return u && typeof u === "object" && !Array.isArray(u)
      ? JSON.stringify(clean(u as Record<string, unknown>, 0))
      : "";
  } catch {
    return "";
  }
}

/**
 * Copy the allow-listed result files from the box's `.autopilot` dir into the runner's: every folder on the way must
 * be a real folder (no link), the file is opened without following a link, must be a regular file and is capped.
 */
export function copyBack(
  from: string,
  to: string,
  keep = false,
  names: readonly (typeof BACK)[number][] = BACK,
): string[] {
  const notes: string[] = [];
  for (const dir of [dirname(from), from])
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [`${dir} is not a folder: nothing copied`];
  // the destination too: a `.autopilot` the base committed as a link would send the runner's writes elsewhere
  for (const dir of [dirname(to), to])
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [`${dir} is not a folder: nothing copied`];
  for (const name of names) {
    const dst = join(to, name);
    // `keep`: a later phase that wrote no such file leaves the earlier one (a fix round has no result.json)
    if (!keep) rmSync(dst, { force: true });
    let fd: number;
    try {
      fd = openSync(join(from, name), FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
    } catch {
      continue;
    }
    rmSync(dst, { force: true });
    let data: Buffer;
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > MAX_COPY) {
        notes.push(`${name} dropped (not a regular file or over ${MAX_COPY} bytes)`);
        continue;
      }
      data = Buffer.alloc(st.size);
      readSync(fd, data, 0, st.size, 0);
    } finally {
      closeSync(fd);
    }
    const text = name === "usage.json" ? cleanUsage(data.toString("utf8")) : data.toString("utf8");
    const out = openSync(dst, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
    try {
      writeSync(out, text);
    } finally {
      closeSync(out);
    }
  }
  return notes;
}

/** The box's copy of the tree: the worktree's commit only (no remote, no hooks, no config of the product repo). */
async function cloneTree(exec: Exec, worktree: string, repo: string, timeoutS: number): Promise<void> {
  const head = (
    await exec(["git", "-C", worktree, "rev-parse", "HEAD"], {
      env: GIT_ENV(repo, worktree),
      timeoutS: 60,
    })
  ).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(head)) throw new SandboxUnavailable(`no commit in ${worktree}`);
  await cloneAt(exec, worktree, repo, { head, timeoutS });
}

/**
 * The runner's own repository may belong to another user (a product checkout owned by its service user). git's
 * ownership check reads `safe.directory` only from protected config, and a local fetch drops command-line config, so
 * the copy's git gets its own global config file naming exactly that repository (its folder, its git dir and, for a
 * linked worktree, the shared one), never `*`; nothing else of root's or the system's config.
 */
function safeDirs(source: string): string[] {
  const real = realpathSync(source);
  const dirs = [real, join(real, ".git")];
  try {
    const link = /^gitdir: (.+)$/m.exec(readFileSync(join(real, ".git"), "utf8"))?.[1]?.trim();
    if (link) {
      const gitdir = realpathSync(resolve(real, link));
      dirs.push(gitdir);
      const common = readFileSync(join(gitdir, "commondir"), "utf8").trim();
      if (common) dirs.push(realpathSync(resolve(gitdir, common)));
    }
  } catch {
    // a plain repository (`.git` is a folder) or no linked worktree data: its folder and `.git` are named already
  }
  return dirs;
}

const GIT_ENV = (repo: string, source?: string) => {
  let global = "/dev/null";
  if (source) {
    global = join(dirname(repo), "gitconfig");
    const lines = safeDirs(source).map((d) => `\tdirectory = ${JSON.stringify(d)}`);
    writeFileSync(global, `[safe]\n${lines.join("\n")}\n`, { mode: 0o600 });
  }
  return { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", HOME: dirname(repo) };
};

/**
 * A fresh standalone copy at commit `head` of the repository at `source` (the runner's own: never a box's copy), no
 * remote, no hooks, no config of the product repo. `base` (a contained run's phase): fetched too and set as
 * `refs/remotes/origin/<baseBranch>`, with history deep enough that their merge-base is in the copy.
 */
export async function cloneAt(
  exec: Exec,
  source: string,
  repo: string,
  o: { head: string; base?: string; baseBranch?: string; depth?: number; timeoutS: number },
): Promise<void> {
  const env = GIT_ENV(repo, source);
  const shas = [o.head, ...(o.base && o.base !== o.head ? [o.base] : [])];
  for (const cmd of [
    ["git", "init", "-q", repo],
    [
      "git",
      "-C",
      repo,
      "-c",
      "protocol.file.allow=always",
      "fetch",
      "-q",
      "--no-tags",
      // the copy is local and thrown away after the phase: no delta search or zlib for its pack (the runner's own
      // upload-pack, a fixed command line; the same objects arrive). Measured per phase copy on 8 product repos,
      // p50 interleaved A/B: 19-62 % less (e.g. 2.9 -> 1.3 s, 7.7 -> 4.5 s, 6.1 -> 2.6 s) for a ~25 % bigger
      // throwaway .git
      "--upload-pack",
      "git -c pack.window=0 -c pack.compression=0 upload-pack",
      "--depth",
      String(Math.max(200, o.depth ?? 0)),
      pathToFileURL(realpathSync(source)).href,
      ...shas,
    ],
    ["git", "-C", repo, "-c", "advice.detachedHead=false", "checkout", "-q", "--detach", o.head],
    ...(o.base && o.baseBranch
      ? [["git", "-C", repo, "update-ref", `refs/remotes/origin/${o.baseBranch}`, o.base]]
      : []),
  ]) {
    const r = await exec(cmd, { env, timeoutS: o.timeoutS });
    if (r.code !== 0)
      throw new SandboxUnavailable(
        `could not copy the worktree (${cmd.slice(0, 4).join(" ")}): ${r.stderr.trim().slice(0, 300)}`,
      );
  }
  rmSync(join(repo, ".git", "hooks"), { recursive: true, force: true });
  ownDir(repo, ".autopilot");
}

/**
 * Make `rel` under `root` a real folder the runner may write into: every step on the way a real folder (made if
 * missing), never a link the tree committed (root would write through it); else SandboxUnavailable. Nothing runs in
 * the copy yet, so nothing can swap a step after the check.
 */
export function ownDir(root: string, rel: string): string {
  let at = root;
  for (const part of rel.split("/").filter(Boolean)) {
    if (part === "..") throw new SandboxUnavailable(`path ${rel} leaves the copy`);
    at = join(at, part);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (!st) mkdirSync(at);
    else if (!st.isDirectory())
      throw new SandboxUnavailable(`${rel}: the tree has a link or file at ${at.slice(root.length + 1)}`);
  }
  return at;
}

/** Write a runner file into a folder `ownDir` made: a new file, never through a link (an old file is replaced). */
export function ownFile(dir: string, name: string, data: string): void {
  const f = join(dir, name);
  rmSync(f, { force: true, recursive: true });
  const fd = openSync(f, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o644);
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

/** Remove what a killed runner left: session dirs older than a day. */
function sweep(): void {
  for (const root of [STATE_ROOT, RUN_ROOT])
    for (const d of existsSync(root) ? readdirSync(root) : [])
      try {
        if (Date.now() - statSync(join(root, d)).mtimeMs > 86400_000)
          rmSync(join(root, d), { recursive: true, force: true });
      } catch {
        // gone meanwhile
      }
}

/** Can this machine start boxes at all? "" = yes, else why not (no session then). */
export function boxProblem(c: BoxConfig): string {
  if (process.platform !== "linux") return `the sandbox needs Linux with systemd (this is ${process.platform})`;
  const uid = process.getuid?.() ?? -1;
  if (uid !== 0) return `the runner is not root (uid ${uid}): it cannot start a session as another user`;
  if (!existsSync("/run/systemd/system")) return "systemd is not running this machine";
  try {
    loadRelay(c.relay);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  if (c.envProblem) return c.envProblem;
  return bindsProblem(c);
}

/** Makes the box of one run (`makeBox` with the host's config; tests pass a stand-in). */
export type BoxFactory = (o: {
  exec: Exec;
  runId: string;
  product: string;
  worktree: string;
  env: Record<string, string | undefined>;
  /** result files still taken back from a session that timed out, once its unit is confirmed stopped */
  salvage?: readonly (typeof BACK)[number][];
}) => Box;

export interface Box {
  /** runs `shell(command)` of the session inside a fresh box; same contract as the runner's `Exec` */
  exec: Exec;
  /** the relay's quota evidence of this box's last session (`relay.ts relayQuota`), or null */
  quota: () => RelayQuota | null;
}

/** Stop the unit and confirm it is gone (no process of its uid left): only then may the runner read or delete. */
export function stopped(unit: string): boolean {
  try {
    execFileSync("systemctl", ["stop", `${unit}.service`], { stdio: "ignore", timeout: 60_000 });
  } catch {
    // not loaded (already collected) or the stop failed: the state query below decides
  }
  try {
    const state = execFileSync("systemctl", ["show", "-p", "ActiveState", "--value", `${unit}.service`], {
      encoding: "utf8",
      timeout: 30_000,
    }).trim();
    return state === "inactive" || state === "failed" || state === "";
  } catch {
    return false; // the manager did not answer: unknown is not stopped
  }
}

/** One box: its unit name and host dirs, reserved by creating them (never reusing or deleting someone else's). */
export interface Reserved {
  tag: string;
  unit: string;
  state: string;
  run: string;
}

export function reserve(product: string, runId: string): Reserved {
  for (const d of [STATE_ROOT, RUN_ROOT]) mkdirSync(d, { recursive: true, mode: 0o700 });
  chmodSync("/var/lib/private", 0o700);
  sweep();
  const prefix = `${product}-${runId}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "")
    .slice(0, 70);
  for (let i = 0; i < 5; i++) {
    const tag = `${prefix}-${randomBytes(4).toString("hex")}`;
    try {
      mkdirSync(join(STATE_ROOT, tag), { mode: 0o700 });
      mkdirSync(join(RUN_ROOT, tag), { mode: 0o700 });
      return { tag, unit: `kit-box-${tag}`, state: join(STATE_ROOT, tag), run: join(RUN_ROOT, tag) };
    } catch {
      // taken: another name
    }
  }
  throw new SandboxUnavailable("could not reserve a session dir");
}

/** systemd's DynamicUser uid range (`systemd.exec(5)`, DynamicUser=): a box's uid is one of these. */
const DYNAMIC_UIDS = [61184, 65519] as const;
const userFiles = new Map<string, string>();
/** /etc/<name> of the host (its own users) plus one entry per DynamicUser uid; built once per process. */
function boxUsers(name: "passwd" | "group", line: (id: number) => string): string {
  const cached = userFiles.get(name);
  if (cached !== undefined) return cached;
  let host = "";
  try {
    host = readFileSync(`/etc/${name}`, "utf8");
  } catch {
    // no host file: the box's own entries only
  }
  const own: string[] = [];
  for (let id = DYNAMIC_UIDS[0]; id <= DYNAMIC_UIDS[1]; id++) own.push(line(id));
  const text = `${host.endsWith("\n") || !host ? host : `${host}\n`}${own.join("\n")}\n`;
  userFiles.set(name, text);
  return text;
}

/** The dirs every box needs besides its copy of the tree: its lib (inner.ts + the drivers), its root, its /etc/hosts. */
export function furnish(c: BoxConfig, b: Reserved, extra: string[] = []): void {
  // systemd 259 ID-maps new root:root private state directories on their managed mount, but not on the raw
  // BindPaths/BindReadOnlyPaths sourced below that directory. A root-owned, non-root-group state directory
  // selects systemd's backward-compatible on-disk DynamicUser ownership handoff instead. The 0700 state
  // and its root-only private parent remain closed, and the runner never assigns or reuses a session UID.
  if (c.legacyStateOwnership) chownSync(b.state, 0, 65534);
  mkdirSync(join(b.state, "lib"), { mode: 0o700 });
  mkdirSync(join(b.run, "root"), { mode: 0o755 });
  // the box's `/` must be searchable by its uid whatever the runner's umask (a unit with UMask=0077 made it 0700)
  chmodSync(join(b.run, "root"), 0o755);
  writeFileSync(join(b.run, "hosts"), "127.0.0.1 localhost\n::1 localhost\n", { mode: 0o644 });
  chmodSync(join(b.run, "hosts"), 0o644);
  for (const [name, line] of [
    ["passwd", (id: number) => `kit-box-${id}:x:${id}:${id}:kit sandbox:/tmp:/usr/sbin/nologin`],
    ["group", (id: number) => `kit-box-${id}:x:${id}:`],
  ] as const) {
    writeFileSync(join(b.run, name), boxUsers(name, line), { mode: 0o644 });
    chmodSync(join(b.run, name), 0o644);
  }
  copyFileSync(join(import.meta.dir, "inner.ts"), join(b.state, "lib", "inner.ts"));
  // a checkout made under umask 077 has 0700 dirs the box's uid cannot enter: the drivers go in as a copy
  // (systemd hands the state dir to that uid), regular files only, no tests
  const copy = (from: string, to: string) =>
    cpSync(from, to, {
      recursive: true,
      dereference: false,
      filter: (src) => {
        const st = lstatSync(src);
        return (st.isDirectory() || st.isFile()) && !src.endsWith(".test.ts");
      },
    });
  copy(c.drivers, join(b.state, "lib", "agent-hosts"));
  // the runner's own code a phase runs inside (rebase.ts): this module's `src`, never the tree's
  for (const e of extra) copy(join(import.meta.dir, "..", e), join(b.state, "lib", "src", e));
}

/** Throw away a box's dirs (only once its unit is confirmed gone; an unconfirmed one is left for the sweep). */
export function discard(b: Reserved): void {
  rmSync(b.state, { recursive: true, force: true });
  rmSync(b.run, { recursive: true, force: true });
  rmSync(join("/var/lib/kit-sandbox", b.tag), { force: true });
}

/**
 * Start the unit, wait for it, confirm it is gone. The caller reads the box's files only after this returned.
 * Exit 78 with the preflight line or a unit that never started = `SandboxUnavailable`.
 */
export async function launch(
  c: BoxConfig,
  o: { exec: Exec; worktree: string },
  b: Reserved,
  plan: Omit<BoxPlan, "unit" | "state" | "run" | "worktree" | "outer">,
  env: Record<string, string>,
  inner: string[],
  opts: Parameters<Exec>[1] = {},
): Promise<Awaited<ReturnType<Exec>>> {
  // systemd's mount lists are space-separated: a path with blanks cannot be named safely
  if (/\s/.test(o.worktree)) throw new SandboxUnavailable(`the worktree path has blanks: ${o.worktree}`);
  const full: BoxPlan = { ...plan, unit: b.unit, state: b.state, run: b.run, worktree: o.worktree, outer: ownUnit() };
  const shim = join(b.state, "lib", "watch");
  writeFileSync(shim, watchShim(o.worktree), { mode: 0o755 });
  chmodSync(shim, 0o755);
  // the extra binds once more right before the unit (a tree changed since the phase began is not mounted)
  const late = bindsProblem(c);
  if (late) throw new SandboxUnavailable(late);
  const argv = ["systemd-run", "--quiet", "--collect", "--wait", "--pipe", `--unit=${b.unit}`];
  for (const p of boxProperties(c, full)) argv.push(`--property=${p}`);
  for (const [k, v] of Object.entries(env)) argv.push("-E", `${k}=${v}`);
  argv.push(`${BOX_BIN}/bun`, `${BOX_LIB}/inner.ts`, ...inner);
  const r = await o.exec(argv, { cwd: "/", stdin: opts.stdin, timeoutS: opts.timeoutS });
  // nothing is read from the box before its unit is gone (a timed-out client leaves the unit running)
  if (!stopped(b.unit))
    throw new SandboxUnavailable(`unit ${b.unit} could not be confirmed stopped; nothing taken from it`);
  const pre = /^kit-sandbox: preflight: .*$/m.exec(r.stderr)?.[0];
  if (r.code === 78 && pre) throw new SandboxUnavailable(pre);
  // 200-245: systemd could not set the unit up (namespace, user, mounts): the session never started
  if (
    r.code !== 0 &&
    ((r.code >= 200 && r.code <= 245) || /Failed to start transient|Interactive authentication/.test(r.stderr))
  )
    throw new SandboxUnavailable(`the box did not start (exit ${r.code}): ${r.stderr.trim().slice(-300)}`);
  return r;
}

/** Every setup error is `SandboxUnavailable` (the run records it; never a session without its box). */
export function setupError(e: unknown): SandboxUnavailable {
  return e instanceof SandboxUnavailable
    ? e
    : new SandboxUnavailable(`setting up the box failed: ${e instanceof Error ? e.message : String(e)}`);
}

/**
 * The boxed session runner for one run. `exec` is the runner's own (for git and systemd-run); the returned `exec`
 * takes the driver command line (`shell(command)`) and runs it in the box, with `.autopilot/prompt.md` copied in and
 * the result files copied back once the unit is confirmed gone. Throws `SandboxUnavailable` when the box cannot be
 * made or its checks fail; a session that timed out (124) or whose unit cannot be confirmed stopped brings nothing
 * back, and an unconfirmed unit keeps its dirs for the sweep.
 */
export function makeBox(
  c: BoxConfig,
  o: {
    exec: Exec;
    runId: string;
    product: string;
    worktree: string;
    env: Record<string, string | undefined>;
    salvage?: readonly (typeof BACK)[number][];
  },
): Box {
  let quota: RelayQuota | null = null;
  const budget = { requests: 0, bytes: 0 };
  const boxed: Exec = async (cmd, opts = {}) => {
    quota = null;
    const problem = boxProblem(c);
    if (problem) throw new SandboxUnavailable(problem);
    const command = cmd.at(-1) ?? "";
    const b = reserve(o.product, o.runId);
    let relay: Relay | null = null;
    let gone = true;
    try {
      let env: Record<string, string>;
      let progs: Record<string, string>;
      try {
        mkdirSync(join(b.state, "ap"), { mode: 0o700 });
        furnish(c, b);
        await cloneTree(o.exec, o.worktree, join(b.state, "repo"), Math.min(600, opts.timeoutS ?? 600));
        for (const f of ["prompt.md", ".gitignore"]) {
          const src = join(o.worktree, ".autopilot", f);
          if (lstatSync(src, { throwIfNoEntry: false })?.isFile()) copyFileSync(src, join(b.state, "ap", f));
        }
        relay = startRelay(c.relay, join(b.run, "model.sock"), undefined, budget);
        progs = programs(o.env);
        if (!progs.bun) throw new SandboxUnavailable("no bun binary to run the box's bridge");
        env = boxEnv({ ...opts.env }, progs, loadRelay(c.relay).env, c.secrets);
      } catch (e) {
        throw setupError(e);
      }
      gone = false;
      const r = await launch(
        c,
        o,
        b,
        { timeoutS: opts.timeoutS ?? 3600, programs: progs },
        env,
        [`${MODEL_PORT}=${BOX_SOCK}`, "--", command],
        opts,
      );
      gone = true;
      quota = relayQuota(relay.stats);
      // a timed-out session brings nothing back, but what the caller names to salvage once the unit is confirmed
      // stopped (a second-check reviewer that wrote `hold` and then ran out of time must still hold)
      const notes =
        r.code !== 124
          ? copyBack(join(b.state, "ap"), join(o.worktree, ".autopilot"))
          : o.salvage?.length && stopped(b.unit)
            ? [
                `timed out: only ${o.salvage.join(", ")} taken back`,
                ...copyBack(join(b.state, "ap"), join(o.worktree, ".autopilot"), false, o.salvage),
              ]
            : ["timed out: nothing taken back"];
      // the run's detail file says where the session ran (runner-written, after the box's own output)
      const where = `[sandbox] session ran in unit ${b.unit} (DynamicUser, no network but the relay: ${relay.stats.requests} model requests, ${relay.stats.denied} refused, ${relay.stats.stripped} provider tools removed)`;
      return { ...r, stderr: [r.stderr, where, ...notes.map((x) => `[sandbox] ${x}`)].join("\n") };
    } finally {
      relay?.stop();
      // an unconfirmed unit keeps its dirs (the sweep removes them a day later); a confirmed one leaves nothing
      if (gone || stopped(b.unit)) discard(b);
    }
  };
  return { exec: boxed, quota: () => quota };
}

/** `autopilot sandbox check`: can this machine box a session, and with which unit? Printed, never secret. */
export function describeBox(c: BoxConfig, env: Record<string, string | undefined>): string {
  const problem = boxProblem(c);
  const plan: BoxPlan = {
    unit: "kit-box-<product>-<run>-<random>",
    state: `${STATE_ROOT}/<tag>`,
    run: `${RUN_ROOT}/<tag>`,
    worktree: "<worktree>",
    timeoutS: 3600,
    programs: programs(env),
    outer: "",
  };
  return [
    problem ? `sandbox: unavailable: ${problem}` : "sandbox: ok",
    `relay: ${c.relay || "(none)"}`,
    ...boxProperties(c, plan),
    ...Object.keys(boxEnv({}, plan.programs, {}, [])).map((k) => `env ${k}`),
  ].join("\n");
}
