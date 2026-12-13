/**
 * Which deployable units of a release changed since the version each one serves now. A unit (a Worker, a service)
 * names its inputs as repo-relative path prefixes; `shared` inputs (shared packages, the lockfile, the kit core)
 * change every unit. The base of each unit is the release its live health reports, so a unit that an earlier,
 * partial release skipped is compared from its own older release, never from another unit's newer one.
 *
 * Safe by default: an unknown base (no health answer, no release field, a sha git does not know, a sha that is not
 * an ancestor of HEAD) means "changed". Only a proven empty diff skips a unit.
 */
import { spawnSync } from "node:child_process";

export interface UnitInputs {
  name: string;
  /** Path prefixes relative to the repo root (`packages/website/`, `bun.lock`). A changed file under one changes the unit. */
  paths: string[];
  /** Release (git sha) the unit serves now, from its health response; undefined when unknown. */
  deployed?: string;
}

export interface UnitChange {
  name: string;
  changed: boolean;
  /** One line for the deploy log: why the unit is (or is not) deployed. */
  reason: string;
  deployed?: string;
  /** Changed input files (at most 20). */
  files: string[];
}

export interface ChangeOptions {
  units: UnitInputs[];
  /** Inputs every unit depends on. */
  shared?: string[];
  /** The release being deployed (default `HEAD`). */
  head?: string;
  /** Path prefixes that never change a unit (its tests, deploy scripts): checked before `paths` and `shared`. */
  ignore?: string[];
  /** Deploy every unit (a `--all` flag). */
  all?: boolean;
  /** Files changed from `base` to `head`, or null when `base` is unknown or not an ancestor. Default: git. */
  diff?: (base: string, head: string) => string[] | null;
}

const under = (file: string, prefixes: string[]) =>
  prefixes.some((p) => file === p || file.startsWith(p.endsWith("/") ? p : `${p}/`));

/** Repo-relative files changed from `base` to `head`; null when git cannot prove `base` is an ancestor of `head`. */
export function gitChangedFiles(base: string, head: string, cwd?: string): string[] | null {
  const git = (args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
  if (git(["merge-base", "--is-ancestor", base, head]).status !== 0) return null;
  const out = git(["diff", "--name-only", `${base}...${head}`]);
  if (out.status !== 0) return null;
  return out.stdout.split("\n").filter(Boolean);
}

export function changedUnits(options: ChangeOptions): UnitChange[] {
  const head = options.head ?? "HEAD";
  const diff = options.diff ?? ((base: string, to: string) => gitChangedFiles(base, to));
  const shared = options.shared ?? [];
  const cache = new Map<string, string[] | null>();
  return options.units.map((unit): UnitChange => {
    const base = { name: unit.name, deployed: unit.deployed, files: [] as string[] };
    if (options.all) return { ...base, changed: true, reason: "--all: every unit is deployed" };
    if (!unit.deployed) return { ...base, changed: true, reason: "deployed release unknown: deploy to be safe" };
    if (!cache.has(unit.deployed)) cache.set(unit.deployed, diff(unit.deployed, head));
    const files = cache.get(unit.deployed);
    if (!files)
      return {
        ...base,
        changed: true,
        reason: `${unit.deployed} is not a known ancestor of ${head}: deploy to be safe`,
      };
    const counted = files.filter((f) => !under(f, options.ignore ?? []));
    const own = counted.filter((f) => under(f, unit.paths));
    const common = counted.filter((f) => under(f, shared));
    const hit = [...new Set([...common, ...own])];
    if (!hit.length)
      return { ...base, changed: false, reason: `no input changed since ${unit.deployed}: keeps ${unit.deployed}` };
    const why = common.length ? `shared input changed (${common[0]})` : `${own.length} input file(s) changed`;
    return { ...base, changed: true, reason: `${why} since ${unit.deployed}`, files: hit.slice(0, 20) };
  });
}
