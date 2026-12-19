#!/usr/bin/env bun
/**
 * `bun kit/core/config/bin/kit.ts [--optional] kit/core/<module>/<file>.ts|.sh [ARGS...]`
 *
 * Runs a Kit file by the path a vendored product has it (package.json scripts, git hooks, agent hooks, deploy
 * scripts). A repo that vendors the Kit runs its own copy, as before (`bun <file>`, `bash <file>.sh`). A repo with
 * thin vendoring (`kit.vendor: "sdk"` in `.kit/manifest.json`), or one without the copy, runs the file of its pinned
 * Kit revision through the host tool `kit-release exec --repo <repo> --kit-path <file>` (exit 78 when that revision is
 * not installed here: never another revision, never a leftover copy). Without kit-release (a sandbox box, which binds
 * the pinned revision read-only at its install path), the installed revision `<release root>/<pin>` (its `.manifest`
 * marker present) is run directly; nothing else.
 * --optional: only when the pinned revision is not installed here (or this machine has no kit-release) say so and
 * exit 0 (the `prepare` hook install of a build job must not fail `bun install`); every other failure keeps its code.
 *
 * The repo is the one this file sits in (`<repo>/kit/core/config/bin/kit.ts`), never the cwd or git's idea of it.
 * Thin vendoring keeps a stub at each Kit entry point (`forward(<its own path>)`, thin.ts), so every caller of the old
 * path (deploy argv, gate steps, effects, hooks, prompts) reaches the pin.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";

const REFUSED = 78;
const root = resolve(import.meta.dir, "../../../..");

const die = (code: number, msg: string): never => {
  console.error(msg);
  process.exit(code);
};

/** The repo's manifest. Absent (ENOENT) = the legacy vendored layout; unreadable = refused (layout unknown). */
function manifest(): { thin: boolean; pin: string } {
  const file = join(root, ".kit", "manifest.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { thin: false, pin: "" };
    return die(REFUSED, `kit: cannot read ${file} (${(e as NodeJS.ErrnoException).code}): cannot tell the Kit layout`);
  }
  try {
    const m = JSON.parse(text) as { kit?: { vendor?: string; commit?: string } };
    return { thin: m.kit?.vendor === "sdk", pin: m.kit?.commit ?? "" };
  } catch {
    return die(REFUSED, `kit: ${file} is unreadable: cannot tell the Kit layout (fix the manifest)`);
  }
}

const run = (cmd: string, argv: string[], env: Record<string, string | undefined> = process.env): never => {
  const r = spawnSync(cmd, argv, { stdio: "inherit", cwd: process.cwd(), env });
  if (r.error) die(127, `kit: cannot start ${cmd}: ${r.error.message}`);
  if (r.signal) process.kill(process.pid, r.signal);
  return process.exit(r.status ?? 1);
};

/** `kit/core/<id>/<rest>` inside the installed revision `rel`, lane mapped like kit-release (`docs` -> `docs/`). */
function revisionFile(rel: string, path: string): string | null {
  const m = /^kit\/core\/([a-z0-9][a-z0-9-]*)\/(.+)$/.exec(path);
  if (!m) return null;
  const [, id, rest] = m as unknown as [string, string, string];
  const real = (lane: string) => existsSync(join(rel, lane, id)) && !existsSync(join(rel, lane, id, "SHIM.md"));
  const lanes = ["host", "core"].filter(real);
  const cands =
    id === "docs" ? [join(rel, "docs", rest)] : (lanes.length ? lanes : ["core"]).map((l) => join(rel, l, id, rest));
  const file = cands.find((c) => existsSync(c));
  if (!file || !statSync(file).isFile()) return null;
  return realpathSync(file).startsWith(realpathSync(rel) + sep) ? file : null;
}

/** Runs the repo-relative Kit file `given` with `args`: own copy (vendored), else the pinned revision. */
export function forward(given: string, args: string[], optional = false, pinOnly = false): never {
  const path = given.replace(/^\.\//, "");
  if (!/^kit\/core\/[a-z0-9-]+\/[^\0]+\.(ts|sh)$/.test(path) || path.split("/").includes(".."))
    die(2, `kit: ${given}: give the repo-relative path kit/core/<module>/<file>.ts|.sh`);
  const { thin, pin } = manifest();
  // a thin-vendoring stub (pinOnly) never runs a local file: a lost or changed manifest would make it start itself
  if (pinOnly && !thin)
    die(REFUSED, `kit: ${path} is a thin-vendoring stub but .kit/manifest.json does not say kit.vendor "sdk"`);
  const interp = (file: string) => (file.endsWith(".sh") ? "bash" : process.execPath);
  const own = join(root, path);
  if (!thin && existsSync(own)) run(interp(own), [own, ...args]);

  const launcher = process.env.KIT_RELEASE_LAUNCHER || Bun.which("kit-release") || undefined;
  if (!launcher) {
    // a box: the pinned revision bound read-only at its install path (never another revision)
    // KIT_RELEASES_DIR: where a build VM mounts the host's releases (the gate's own pin check reads it too)
    const releases = process.env.KIT_RELEASE_ROOT || process.env.KIT_RELEASES_DIR || "/opt/kit/releases";
    const rel = /^[0-9a-f]{40}$/.test(pin) ? join(releases, pin) : "";
    // its marker must name exactly the pin (as kit-release resolve_installed checks)
    const marker = (() => {
      try {
        return (JSON.parse(readFileSync(join(rel, "KIT_RELEASE.json"), "utf8")) as { sha?: string }).sha;
      } catch {
        return undefined;
      }
    })();
    const file = rel && marker === pin && existsSync(join(rel, ".manifest")) ? revisionFile(rel, path) : null;
    if (file) run(interp(file), [file, ...args], { ...process.env, KIT_PIN: pin, KIT_HOME: rel });
    if (optional) {
      console.error(`kit: skipped ${path} (no copy in the repo, no kit-release, pin not installed here)`);
      process.exit(0);
    }
    die(REFUSED, `kit: ${path} is not in the repo (thin vendoring) and neither kit-release nor the pin is here`);
  }
  // an older kit-release ignored options it did not know (it would run the autopilot runner instead of this file)
  const features = spawnSync(launcher as string, ["features"], { encoding: "utf8" });
  const have = features.status === 0 ? features.stdout.split("\n") : [];
  if (!have.includes("kit-path") || !have.includes("keep-cwd"))
    die(REFUSED, `kit: ${launcher} is too old for thin vendoring (kit-path, keep-cwd): reinstall the host tools`);
  // the caller's cwd stays, as with `bun <file>` (the pin is still read from this repo)
  const opts = ["--keep-cwd", ...(optional ? ["--if-installed"] : [])];
  const exec = ["exec", "--repo", root, ...opts, "--kit-path", path, "--", ...args];
  return run(launcher as string, exec);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const optional = argv[0] === "--optional";
  if (optional) argv.shift();
  const pinOnly = argv[0] === "--pin-only";
  if (pinOnly) argv.shift();
  const [given, ...args] = argv;
  if (!given) die(2, "usage: bun kit/core/config/bin/kit.ts [--optional] [--pin-only] kit/core/<module>/<file> [args]");
  forward(given as string, args, optional, pinOnly);
}
