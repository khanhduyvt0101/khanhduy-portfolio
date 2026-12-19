/**
 * Kit pin at dispatch (`docs/standards/host-operations.md` "Kit revisions on the host"). A host installs each Kit
 * revision once under `<releases>/<sha>` (host tool `kit-release`, no global "current"); a product pins one revision
 * with `kit.commit` of its `.kit/manifest.json`. The dispatcher resolves the pin and starts the runner of that
 * revision with `KIT_PIN=<sha>` and `KIT_HOME=<releases>/<sha>`; every Kit entry point (runner, CLI, gates, rollout)
 * then refuses to run as any other installed revision, a vendored copy or a checkout (exit 78), so a missing or
 * mismatched pin stops the job instead of falling back to whatever Kit is lying around. Without `KIT_PIN` (or with it
 * empty: agent sessions and gate steps clear it) nothing changes: a product's vendored Kit runs as before.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Exit code of a refused pin (sysexits EX_CONFIG): the job did not start, nothing was changed. */
export const PIN_EXIT = 78;
/** The marker `kit-release install` writes at the top of every installed revision. */
export const RELEASE_MARKER = "KIT_RELEASE.json";
export const DEFAULT_RELEASES_DIR = "/opt/kit/releases";

type Env = Record<string, string | undefined>;

export const isSha = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{40}$/.test(s);

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};

/** The pin of a product repo: `kit.commit` of `.kit/manifest.json`, or why there is none. */
export function readPin(repo: string): { sha: string } | { error: string } {
  const file = join(repo, ".kit", "manifest.json");
  if (!existsSync(file)) return { error: `no ${file}` };
  const m = readJson(file) as { kit?: { commit?: unknown } } | undefined;
  if (m === undefined) return { error: `${file} is not valid JSON` };
  const sha = m?.kit?.commit;
  if (!isSha(sha)) return { error: `${file} kit.commit is not a full 40-hex commit` };
  return { sha };
}

/**
 * Which installed Kit revision the code in `dir` is (the marker `kit-release install` wrote above it), or null: a
 * product's vendored Kit or a Kit checkout is no proven revision (a vendored file may be customised while the
 * manifest names the commit), so it never runs under a pin.
 */
export function ownRevision(dir: string): { sha: string; where: string } | null {
  let d = resolve(dir);
  for (let i = 0; i < 8; i++) {
    const marker = join(d, RELEASE_MARKER);
    if (existsSync(marker)) {
      const sha = (readJson(marker) as { sha?: unknown } | null | undefined)?.sha;
      return isSha(sha) ? { sha, where: d } : null;
    }
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return null;
}

/** Null when the code in `dir` may run under `env`, else the refusal line. */
export function pinRefusal(dir: string, env: Env = process.env): string | null {
  const pin = env.KIT_PIN;
  if (pin === undefined || pin === "") return null;
  if (!isSha(pin)) return "kit: refused: KIT_PIN is not a full 40-hex commit";
  const own = ownRevision(dir);
  if (!own) return `kit: refused: dispatch pinned Kit ${pin}, but ${resolve(dir)} is no installed revision`;
  if (own.sha !== pin) return `kit: refused: dispatch pinned Kit ${pin}, but this code is ${own.sha} (${own.where})`;
  return null;
}

/** Entry-point guard: exits 78 when this code is not the revision the dispatcher pinned. */
export function assertPin(dir: string, env: Env = process.env): void {
  const why = pinRefusal(dir, env);
  if (!why) return;
  console.error(why);
  process.exit(PIN_EXIT);
}

/**
 * A `kit/core/<module>/...` path as the product sees it, mapped into the pinned revision (`KIT_HOME`) when the run is
 * pinned: host modules live under `host/`, product SDKs under `core/`. Unpinned runs keep the path unchanged.
 */
export function kitPath(rel: string, env: Env = process.env): string {
  const home = env.KIT_PIN ? env.KIT_HOME : undefined;
  const m = /^(?:\.\/)?kit\/core\/([a-z0-9-]+)\/(.*)$/.exec(rel);
  if (!home || !m) return rel;
  const [, id, rest] = m as unknown as [string, string, string];
  // a lane dir holding SHIM.md only forwards to the real module in the other lane (it may re-export without running)
  const real = (lane: string) => existsSync(join(home, lane, id)) && !existsSync(join(home, lane, id, "SHIM.md"));
  return join(home, real("host") || !real("core") ? "host" : "core", id, rest);
}

/** `bun kit/core/<module>/...` commands mapped the same way (the rest of the command line stays as it is). */
export const kitCommandPath = (cmd: string, env: Env = process.env): string =>
  cmd.replace(/^bun ((?:\.\/)?kit\/core\/[a-z0-9-]+\/\S+)/, (all: string, p: string) =>
    // the product's own launcher finds its repo from where it sits: it must stay the repo's copy
    /^(?:\.\/)?kit\/core\/config\/bin\/kit\.ts$/.test(p) ? all : `bun ${kitPath(p, env)}`,
  );

/** `kit.vendor` is "sdk" in the repo's manifest (thin vendoring). An unreadable manifest counts as thin: the pin. */
export function isThinRepo(repo: string): boolean {
  let text: string;
  try {
    text = readFileSync(join(repo, ".kit", "manifest.json"), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
  try {
    return (JSON.parse(text) as { kit?: { vendor?: string } }).kit?.vendor === "sdk";
  } catch {
    return true;
  }
}

/** The Kit modules thin vendoring does not copy that a product command may run (lanes.ts LINKED_MODULES, code ones). */
const HOST_LANE_FILE = /^(?:\.\/)?kit\/core\/(?:autopilot|cli)\/[A-Za-z0-9_./@-]+\.(?:ts|sh)$/;
// `[VAR=value ...] bun|bash [run] ["']kit/core/<module>/<file>["']`
const INVOCATION =
  /^((?:[A-Za-z_][A-Za-z0-9_]*=[^\s'"]*[ \t]+)*)(bun|bash)([ \t]+(?:run[ \t]+)?)(["']?)((?:\.\/)?kit\/core\/[a-z0-9-]+\/[A-Za-z0-9_./@-]+)\4(?=$|[\s;&|)])/;

/**
 * A PRODUCT command (deploy, rollback, verify, warm, search submit, release frame) started by a pinned dispatcher: each
 * direct `bun|bash kit/core/{autopilot,cli}/<file>` invocation runs the pinned revision's file (thin vendoring
 * has no copy). Only unquoted command positions are touched (start, after `;` `&&` `||` `|` `(`, behind a
 * `kit-search <p>` wrapper); quoted text, arguments, the product's own launcher, SDKs, gates and rollout stay as
 * written. With `repo`: a vendored product's own copy stays its own (only a thin product or a missing copy maps).
 * Unpinned: unchanged.
 */
export function productKitCommand(cmd: string, env: Env = process.env, repo?: string): string {
  if (!env.KIT_PIN || !env.KIT_HOME) return cmd;
  // a thin product keeps a stub at every entry point that resolves ITS OWN pin (the tree may sit on a newer base than
  // the dispatcher's): nothing to map. A vendored product keeps running its own copy; only a missing copy maps.
  if (repo !== undefined && isThinRepo(repo)) return cmd;
  const local = (path: string) => repo !== undefined && existsSync(join(repo, path));
  let out = "";
  let i = 0;
  let quote: string | null = null;
  let atCommand = true;
  while (i < cmd.length) {
    const ch = cmd[i] as string;
    if (quote) {
      if (ch === "\\" && quote === '"') {
        out += cmd.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      out += ch;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      atCommand = false;
      out += ch;
      i++;
      continue;
    }
    if (ch === "\\") {
      out += cmd.slice(i, i + 2);
      i += 2;
      atCommand = false;
      continue;
    }
    if (atCommand && !/\s/.test(ch)) {
      const rest = cmd.slice(i);
      const wrapper = /^kit-search[ \t]+[a-z0-9-]+[ \t]+/.exec(rest);
      if (wrapper) {
        out += wrapper[0];
        i += wrapper[0].length;
        continue;
      }
      const m = INVOCATION.exec(rest);
      if (m) {
        const [whole, vars, run, gap, q, path] = m as unknown as [string, string, string, string, string, string];
        const mapped = HOST_LANE_FILE.test(path) && !local(path) ? kitPath(path, env) : path;
        out += `${vars}${run}${gap}${q}${mapped}${q}`;
        i += whole.length;
        atCommand = false;
        continue;
      }
    }
    // a here-document body is data: copied as it is up to its delimiter line
    const here = /^<<(-?)[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/.exec(cmd.slice(i));
    if (here) {
      const [tok, dash, , word] = here as unknown as [string, string, string, string];
      out += tok;
      i += tok.length;
      const eol = cmd.indexOf("\n", i);
      if (eol < 0) continue;
      out += cmd.slice(i, eol + 1);
      i = eol + 1;
      while (i < cmd.length) {
        const end = cmd.indexOf("\n", i);
        const line = cmd.slice(i, end < 0 ? cmd.length : end + 1);
        out += line;
        i += line.length;
        if ((dash ? line.replace(/^\t+/, "") : line).replace(/\n$/, "") === word) break;
      }
      atCommand = true;
      continue;
    }
    const two = cmd.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      out += two;
      i += 2;
      atCommand = true;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "(" || ch === "\n") atCommand = true;
    else if (!/\s/.test(ch)) atCommand = false;
    out += ch;
    i++;
  }
  return out;
}

/**
 * The env of a PRODUCT command (deploy, rollback, verify, warm, release scripts) started by a pinned Kit: the pin is for
 * the Kit's own code, the product's commands run its vendored Kit (`kit/core/...`), whose entry points would refuse a
 * dispatch pin (78) like gate steps and agent sessions would. Unpinned runs: unchanged values, just the cleared keys.
 */
export const productEnv = <T extends Record<string, string | undefined>>(
  env: T,
): T & { KIT_PIN: string; KIT_HOME: string; KIT_RELEASE_LAUNCHER: string } => ({
  ...env,
  KIT_PIN: "",
  KIT_HOME: "",
  KIT_RELEASE_LAUNCHER: "",
});

/**
 * Build-queue priority of a RELEASE command (its builds, images, uploads): users wait on it, background checks do not.
 * Without it a release's builds queued minutes behind agents' gates (a three-part release waited 130-290 s per build
 * job before running 75-100 s). `BUILDQ_URGENT=0` in the caller's environment keeps the normal priority; buildq caps
 * urgent jobs per lane and day (`urgent_per_day`), past it a job queues normally.
 */
export const releaseUrgency = (env: Env = process.env): { BUILDQ_URGENT: string } => ({
  BUILDQ_URGENT: env.BUILDQ_URGENT === "0" ? "0" : "1",
});

/**
 * Build-queue class of a gate the runner starts. The deploy gate qualifies a release: urgent like the release command
 * (`releaseUrgency`). A change's fast/full gate is normal work, stated explicitly: never urgent because the runner
 * inherited `BUILDQ_URGENT`/`BUILDQ_CLASS`, never background by a dispatcher default (detached, class rules).
 */
export const gateClass = (
  name: "fast" | "full" | "deploy",
  env: Env = process.env,
): { BUILDQ_URGENT: string; BUILDQ_CLASS?: string } =>
  name === "deploy" ? releaseUrgency(env) : { BUILDQ_URGENT: "0", BUILDQ_CLASS: "normal" };

/**
 * The pin Kit files of a product command resolve against: this process's (`kit-release exec` sets KIT_PIN/KIT_HOME),
 * or, without one (a gate step: product env), the installed revision this code itself runs from (`.manifest` marker
 * of kit-release install). None in a Kit checkout or a vendored product's copy.
 */
export function runningPin(env: Env = process.env): { KIT_PIN: string; KIT_HOME: string } | null {
  if (env.KIT_PIN && env.KIT_HOME) return { KIT_PIN: env.KIT_PIN, KIT_HOME: env.KIT_HOME };
  const own = resolve(import.meta.dir, "../../..");
  return existsSync(join(own, ".manifest")) && existsSync(join(own, "host"))
    ? { KIT_PIN: own.split("/").pop() as string, KIT_HOME: own }
    : null;
}
