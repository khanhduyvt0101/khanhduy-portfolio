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
  /**
   * Workspace dirs whose dependency closure the unit's build reads (`packages/server`). With it, a changed root
   * `bun.lock` / `package.json` changes the unit only when a package in that closure changed (lockfileChange); without
   * it (or when the change cannot be read) they stay shared inputs that change every unit.
   */
  packages?: string[];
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
  /** A file's content at a revision, or null (unknown). Default: `git show <rev>:<file>`. */
  show?: (rev: string, file: string) => string | null;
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

type Lock = { workspaces: Record<string, Record<string, unknown>>; packages: Record<string, unknown[]> } & Record<
  string,
  unknown
>;

/** bun.lock (text format: JSON with trailing commas) parsed, or null. */
export function parseBunLock(text: string | null): Lock | null {
  if (!text) return null;
  try {
    const lock = JSON.parse(text.replace(/,(\s*[}\]])/g, "$1")) as Lock;
    return lock && typeof lock.workspaces === "object" && typeof lock.packages === "object" ? lock : null;
  } catch {
    return null;
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const depNames = (o: unknown): string[] => {
  if (!o || typeof o !== "object") return [];
  const r = o as Record<string, unknown>;
  return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap((k) =>
    r[k] && typeof r[k] === "object" ? Object.keys(r[k] as object) : [],
  );
};

/**
 * Packages whose resolution changed between two bun.lock files (keys of `packages`, workspace names), or null when
 * anything else in the lockfile changed (overrides, patches, catalogs, an unreadable file): then it is a change for
 * every unit.
 */
export function lockfileChange(before: Lock | null, after: Lock | null): Set<string> | null {
  if (!before || !after) return null;
  const changed = new Set<string>();
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (["workspaces", "packages", "lockfileVersion", "configVersion"].includes(key)) continue;
    if (same(before[key], after[key])) continue;
    if (key !== "trustedDependencies") return null;
    const a = new Set((before[key] as string[] | undefined) ?? []);
    const b = new Set((after[key] as string[] | undefined) ?? []);
    for (const n of [...a, ...b]) if (a.has(n) !== b.has(n)) changed.add(n);
  }
  if (!same(before.lockfileVersion, after.lockfileVersion)) return null;
  for (const dir of new Set([...Object.keys(before.workspaces), ...Object.keys(after.workspaces)])) {
    const a = before.workspaces[dir];
    const b = after.workspaces[dir];
    if (same(a, b)) continue;
    for (const ws of [a, b]) if (ws && typeof ws.name === "string") changed.add(ws.name);
  }
  for (const key of new Set([...Object.keys(before.packages), ...Object.keys(after.packages)]))
    if (!same(before.packages[key], after.packages[key])) changed.add(key);
  return changed;
}

/** Package keys and workspace names a build of the workspace dirs `roots` can read (over-approximated). */
export function lockClosure(lock: Lock, roots: string[]): Set<string> {
  const byName = new Map<string, Record<string, unknown>>();
  for (const ws of Object.values(lock.workspaces)) if (typeof ws?.name === "string") byName.set(ws.name, ws);
  const keys = Object.keys(lock.packages);
  const seen = new Set<string>();
  const todo: { key: string; parent: string }[] = [];
  const push = (name: string, parent: string) => {
    // a nested resolution (`parent/name`) wins over the top-level one; visit both (safe)
    if (parent) todo.push({ key: `${parent}/${name}`, parent });
    todo.push({ key: name, parent: "" });
  };
  for (const dir of roots) {
    const ws = lock.workspaces[dir];
    if (!ws) continue;
    if (typeof ws.name === "string") seen.add(ws.name);
    for (const d of depNames(ws)) push(d, "");
  }
  while (todo.length) {
    const { key } = todo.pop() as { key: string; parent: string };
    if (seen.has(key)) continue;
    seen.add(key);
    const ws = byName.get(key);
    if (ws) for (const d of depNames(ws)) push(d, "");
    const entry = lock.packages[key];
    if (entry) {
      for (const d of depNames(entry[2])) push(d, key);
      for (const k of keys) if (k.startsWith(`${key}/`)) todo.push({ key: k, parent: key });
    }
  }
  return seen;
}

/** A root package.json change limited to `workspaces` / `trustedDependencies` (the lockfile says what moved). */
const rootManifestOnlyWorkspaces = (before: string | null, after: string | null): boolean => {
  try {
    const a = JSON.parse(before ?? "") as Record<string, unknown>;
    const b = JSON.parse(after ?? "") as Record<string, unknown>;
    // mirrored in bun.lock (workspaces, trusted lifecycle scripts) and judged there by lockfileChange
    for (const k of ["workspaces", "trustedDependencies"]) {
      delete a[k];
      delete b[k];
    }
    return same(a, b);
  } catch {
    return false;
  }
};

export function changedUnits(options: ChangeOptions): UnitChange[] {
  const head = options.head ?? "HEAD";
  const diff = options.diff ?? ((base: string, to: string) => gitChangedFiles(base, to));
  const show =
    options.show ??
    ((rev: string, file: string) => {
      const r = spawnSync("git", ["show", `${rev}:${file}`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
      return r.status === 0 ? r.stdout : null;
    });
  const shared = options.shared ?? [];
  const cache = new Map<string, string[] | null>();
  const locks = new Map<string, Lock | null>();
  const lockAt = (rev: string) => {
    if (!locks.has(rev)) locks.set(rev, parseBunLock(show(rev, "bun.lock")));
    return locks.get(rev) ?? null;
  };
  /** The root dependency files did not change anything the unit's packages read (proven, else false). */
  const depsUnaffected = (unit: UnitInputs, base: string, files: string[]): boolean => {
    if (!unit.packages?.length) return false;
    if (
      files.includes("package.json") &&
      !rootManifestOnlyWorkspaces(show(base, "package.json"), show(head, "package.json"))
    )
      return false;
    if (!files.includes("bun.lock")) return true;
    const before = lockAt(base);
    const after = lockAt(head);
    const changed = lockfileChange(before, after);
    if (!changed || !before || !after) return false;
    const reads = new Set([...lockClosure(before, unit.packages), ...lockClosure(after, unit.packages)]);
    return ![...changed].some((n) => reads.has(n));
  };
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
    let common = counted.filter((f) => under(f, shared));
    const rootDeps: string[] = common.filter((f) => f === "bun.lock" || f === "package.json");
    if (rootDeps.length && depsUnaffected(unit, unit.deployed, rootDeps))
      common = common.filter((f) => !rootDeps.includes(f));
    const hit = [...new Set([...common, ...own])];
    if (!hit.length)
      return { ...base, changed: false, reason: `no input changed since ${unit.deployed}: keeps ${unit.deployed}` };
    const why = common.length ? `shared input changed (${common[0]})` : `${own.length} input file(s) changed`;
    return { ...base, changed: true, reason: `${why} since ${unit.deployed}`, files: hit.slice(0, 20) };
  });
}

/**
 * What a Kit update moves in a product: the pin link and the Kit's records (`.kit/`), and the vendored modules
 * (`kit/`). Never the product's own code.
 */
export const KIT_SYNC_PATHS = [".kit/", "kit/"] as const;
export const isKitSync = (file: string) => KIT_SYNC_PATHS.some((p) => file.startsWith(p));

export interface AppChange {
  /**
   * `app`: an input of the app's own code changed: release it (with its notes). `kit-only`: only Kit sync paths among
   * the inputs changed: defer the app to its next own change, which then carries the Kit moves (a nightly Kit sync
   * must not leave a store/desktop app pending without notes and block every later release). `none`: no input
   * changed. `unknown`: the base is not a known ancestor: release to be safe.
   */
  state: "app" | "kit-only" | "none" | "unknown";
  /** The app's own changed inputs (at most 20). */
  app: string[];
  /** Kit sync paths among the changed inputs (at most 20). */
  kit: string[];
}

/**
 * Whether a client app (desktop or store app) has its own change between two releases. `match` names the app's
 * inputs (a regexp over repo-relative paths, as the product's release plan writes them, often including `.kit/pin`);
 * `except` drops paths that never reach the app (its release scripts, their tests). `files` = the changed files, or
 * null when the base is unknown.
 */
export function appChange(files: string[] | null, match: RegExp, except?: RegExp): AppChange {
  if (!files) return { state: "unknown", app: [], kit: [] };
  const inputs = files.filter((f) => match.test(f) && !except?.test(f));
  const kit = inputs.filter(isKitSync);
  const app = inputs.filter((f) => !isKitSync(f));
  const state = app.length ? "app" : kit.length ? "kit-only" : "none";
  return { state, app: app.slice(0, 20), kit: kit.slice(0, 20) };
}
