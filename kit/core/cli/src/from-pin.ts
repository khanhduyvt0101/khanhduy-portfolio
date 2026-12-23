import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import { type Kit, moduleFiles } from "./kitsource.ts";
import { moduleSource } from "./lanes.ts";
import { packageClosure } from "./package-closure.ts";
import { clearPinnedBunCopies } from "./pinned-bun-install.ts";
import { KitError } from "./result.ts";
import { stripLaunches, withoutComments } from "./thin.ts";

/**
 * Modules from the pin (`kit.fromPin`, thin vendoring only): the product keeps no copy of these modules; it reads them
 * from its pinned revision as installed on the host, through one committed symlink:
 *
 *   .kit/pin -> /opt/kit/releases/<kit.commit>
 *
 * Native code by path (`../../.kit/pin/core/mobile/ios/KitMobile` in an Xcode/XcodeGen project, a Gradle `projectDir` with its
 * build directory moved into the product: the release is read-only), JavaScript as an installable package that
 * kit-release builds for the revision (`"@kit/watch": "file:<to root>/.kit/pin/packages/@kit/watch"`; the package
 * manager copies it into node_modules). `kit update` re-points the link with every pin move, so the link and the
 * manifest's commit never differ in a commit (doctor checks it).
 */
export const PIN_LINK = ".kit/pin";
/** Where every host installs Kit revisions (kit-release KIT_RELEASE_ROOT; build machines link it there). */
export const PIN_ROOT = "/opt/kit/releases";
export const pinTarget = (commit: string): string => `${PIN_ROOT}/${commit}`;

/**
 * Modules that cannot come from the pin: the launcher and config the product's own scripts start (`kit.config.ts`
 * imports it), runner-side modules thin vendoring already links, and modules whose copy the thin rules keep for other
 * reasons (gates, rollout and channel stubs).
 */
const NEVER = new Set(["config", "cli", "autopilot", "docs", "skills", "gates", "rollout", "channels"]);

export function fromPinOf(manifest: { kit: { fromPin?: string[] } }): string[] {
  return manifest.kit.fromPin ?? [];
}

/** Checks a `--from-pin` list against the kit and the product; returns it sorted, deduplicated. */
export function validFromPin(kit: Kit, ids: string[], installed: readonly string[]): string[] {
  const out = [...new Set(ids.map((s) => s.trim()).filter(Boolean))].sort();
  for (const id of out) {
    if (NEVER.has(id)) throw new KitError(`--from-pin: module "${id}" cannot come from the pin (it stays vendored)`);
    if (!kit.modules.includes(id))
      throw new KitError(`--from-pin: unknown module "${id}"`, 1, { available: kit.modules });
    if (!installed.includes(id)) throw new KitError(`--from-pin: module "${id}" is not installed in this product`);
    // a service module (its own gate steps, tests and fixtures) runs from its copy
    if (kit.installable[id] || existsSync(join(kit.root, moduleSource(kit.root, id), "module.json")))
      throw new KitError(`--from-pin: module "${id}" is an installable service: it stays vendored`);
  }
  return out;
}

/** Directories of the `@kit/*` packages inside the given modules (product paths), by package name. */
export function pinnedPackages(kit: Kit, ids: readonly string[]): Map<string, string> {
  return new Map([...packageDirs(kit, ids)].map(([name, d]) => [name, d.product]));
}

/** `@kit/*` packages inside the given modules: their product path and their directory in the Kit tree. */
function packageDirs(kit: Kit, ids: readonly string[]): Map<string, { product: string; tree: string; id: string }> {
  const out = new Map<string, { product: string; tree: string; id: string }>();
  for (const id of ids)
    for (const f of moduleFiles(kit, id)) {
      if (posix.basename(f.rel) !== "package.json" || f.rel.includes("node_modules/")) continue;
      try {
        const name = (JSON.parse(readFileSync(f.abs, "utf8")) as { name?: unknown }).name;
        if (typeof name === "string" && name.startsWith("@kit/"))
          out.set(name, {
            product: posix.dirname(f.rel),
            tree: posix.dirname(posix.relative(kit.root.split("\\").join("/"), f.abs.split("\\").join("/"))),
            id,
          });
      } catch {}
    }
  return out;
}

/**
 * The Kit packages each pinned package needs as peers (its copied files import them by name: `@kit/watch/node` in
 * mcp), transitively. A peer whose module is not from the pin too is refused: the product would have two copies.
 */
export function pinPeers(kit: Kit, ids: readonly string[]): Map<string, string[]> {
  const dirs = packageDirs(kit, ids);
  const all = packageDirs(kit, kit.modules);
  const out = new Map<string, string[]>();
  for (const [name, d] of dirs) {
    const peers = packageClosure(kit.root, d.tree, name).peers.filter((p) => all.has(p));
    const missing = peers.filter((p) => !dirs.has(p));
    if (missing.length)
      throw new KitError(
        `--from-pin: ${name} imports ${missing.join(", ")}; take ${missing.map((p) => all.get(p)?.id).join(", ")} from the pin too`,
      );
    out.set(name, peers);
  }
  return out;
}

/** Product package.json files (git-known, outside the vendored Kit, .kit and node_modules). */
function productPackageFiles(root: string): string[] {
  const r = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "package.json", "*/package.json"],
    {
      cwd: root,
      encoding: "utf8",
    },
  );
  if (r.status !== 0) throw new KitError(`cannot list the package.json files of ${root} (git ls-files)`);
  return r.stdout
    .split("\0")
    .filter(
      (f) =>
        f &&
        !f.startsWith("kit/") &&
        !f.startsWith(".kit/") &&
        !f.includes("node_modules/") &&
        existsSync(join(root, f)),
    )
    .sort();
}

const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
/** `file:<...>/.kit/pin/packages/@kit/<name>` -> the name. */
const PIN_SPEC = /^file:(?:\.\.?\/)*(?:[^"]*\/)?\.kit\/pin\/packages\/(@kit\/[a-z0-9][a-z0-9._-]*)$/;

/**
 * The dependency rewrite a pin switch needs in the product's package.json files: a `@kit/*` package of a module from
 * the pin becomes `file:<to root>/.kit/pin/packages/<name>`; one that points at the pin but whose module is vendored
 * again goes back to `workspace:*`. Returns the files it changed (written when `write`); text keeps its indentation.
 */
export function rewritePinDeps(
  root: string,
  packages: ReadonlyMap<string, string>,
  write: boolean,
  peers: ReadonlyMap<string, readonly string[]> = new Map(),
): string[] {
  const changed: string[] = [];
  for (const f of productPackageFiles(root)) {
    const text = readFileSync(join(root, f), "utf8");
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(text);
    } catch {
      continue;
    }
    const up = posix.relative(posix.dirname(f), ".") || ".";
    let edits = 0;
    // the peers of every pinned package this file declares (transitively) are declared too, from the pin
    const declared = new Set(
      DEP_FIELDS.flatMap((field) => Object.keys((pkg[field] as Record<string, string> | undefined) ?? {})),
    );
    const need: string[] = [];
    const visit = (name: string) => {
      for (const p of peers.get(name) ?? [])
        if (!declared.has(p) && !need.includes(p)) {
          need.push(p);
          visit(p);
        }
    };
    for (const name of declared) if (packages.has(name)) visit(name);
    if (need.length) {
      const deps = ((pkg.dependencies as Record<string, string> | undefined) ?? {}) as Record<string, string>;
      for (const p of need) deps[p] = `file:${up === "." ? "." : up}/${PIN_LINK}/packages/${p}`;
      pkg.dependencies = deps;
      edits += need.length;
    }
    for (const field of DEP_FIELDS) {
      const deps = pkg[field] as Record<string, string> | undefined;
      if (!deps || typeof deps !== "object") continue;
      for (const [name, spec] of Object.entries(deps)) {
        if (typeof spec !== "string" || !name.startsWith("@kit/")) continue;
        const want = packages.has(name)
          ? `file:${up === "." ? "." : up}/${PIN_LINK}/packages/${name}`
          : PIN_SPEC.test(spec)
            ? "workspace:*"
            : spec;
        if (want !== spec) {
          deps[name] = want;
          edits++;
        }
      }
    }
    if (!edits) continue;
    changed.push(f);
    if (write) {
      const indent = /^[ \t]+(?=")/m.exec(text)?.[0] ?? "  ";
      writeFileSync(join(root, f), `${JSON.stringify(pkg, null, indent)}\n`);
    }
  }
  return changed;
}

/** Product files whose paths the pin switch touches (git-known, outside the Kit copies; prose and lockfiles skipped). */
function productTextFiles(root: string): string[] {
  const r = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new KitError(`cannot list the files of ${root} (git ls-files)`);
  return r.stdout
    .split("\0")
    .filter(
      (f) =>
        f &&
        !f.startsWith("kit/") &&
        !f.startsWith(".kit/") &&
        !f.includes("node_modules/") &&
        !/\.(md|mdx|lock|lockb)$|(^|\/)(bun\.lock|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(f),
    );
}

/**
 * Product paths a pin switch would break, before anything is written: a directory or file under `kit/core/<module>`
 * of a module from the pin (an XcodeGen `path:`, a Gradle `projectDir`: the copy is gone; globs and launcher operands
 * are fine, a contract test step runs from the pin), and `.kit/pin/core/<module>` of a module that is copied again
 * (the link and that path go away). `<file> (names <path>)`.
 */
export function pinPathProblems(root: string, kit: Kit, now: readonly string[], was: readonly string[]): string[] {
  const leaving = was.filter((id) => !now.includes(id));
  if (!now.length && !leaving.length) return [];
  const moduleOf = (path: string) =>
    [...kit.modules].sort((a, b) => b.length - a.length).find((m) => path === m || path.startsWith(`${m}/`));
  const out: string[] = [];
  // a package.json dependency on a package from the pin is rewritten by the switch itself (rewritePinDeps)
  const rewritten = new Set(pinnedPackages(kit, now).keys());
  for (const f of productTextFiles(root)) {
    const p = join(root, f);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 4_000_000) continue;
    const buf = readFileSync(p);
    if (buf.includes(0)) continue;
    // documentation (comments, prose) builds no path
    let raw = buf.toString("utf8");
    if (/(^|\/)package\.json$/.test(f) && rewritten.size)
      try {
        const pkg = JSON.parse(raw) as Record<string, unknown>;
        for (const field of DEP_FIELDS) {
          const deps = pkg[field] as Record<string, string> | undefined;
          for (const name of Object.keys(deps ?? {})) if (rewritten.has(name)) delete deps?.[name];
        }
        raw = JSON.stringify(pkg);
      } catch {}
    const text = stripLaunches(withoutComments(f, raw));
    for (const m of text.matchAll(/(?<![\w.-])kit\/core\/([A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*)\/?(\*?)/g)) {
      const path = (m[1] as string).replace(/\/+$/, "");
      if (m[2] || /\/contract\.test\.ts$/.test(path)) continue;
      const id = moduleOf(path);
      if (id && now.includes(id)) out.push(`${f} (names kit/core/${path})`);
    }
    for (const m of text.matchAll(/(?<![\w-])\.kit\/pin\/core\/([A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*)/g)) {
      const id = moduleOf(m[1] as string);
      if (id && leaving.includes(id)) out.push(`${f} (names .kit/pin/core/${m[1]})`);
    }
    if (!now.length && /(?<![\w-])\.kit\/pin(?![\w.-])/.test(text) && !/(^|\/)package\.json$/.test(f))
      out.push(`${f} (names .kit/pin)`);
  }
  return [...new Set(out)].sort();
}

/** `.kit/pin` as it is now: the link target, "missing", or "not a link". */
export function pinLinkState(root: string): string {
  const p = join(root, PIN_LINK);
  let st: ReturnType<typeof lstatSync> | undefined;
  try {
    st = lstatSync(p);
  } catch {
    return "missing";
  }
  return st.isSymbolicLink() ? readlinkSync(p) : "not a link";
}

/** Points `.kit/pin` at the revision (or removes it when no module comes from the pin). */
export function writePinLink(root: string, commit: string, ids: readonly string[]): void {
  const p = join(root, PIN_LINK);
  const state = pinLinkState(root);
  if (state === "not a link") throw new KitError(`${PIN_LINK} exists and is not a symlink: move it away first`);
  if (!ids.length) {
    if (state !== "missing") rmSync(p, { force: true });
    return;
  }
  if (state === pinTarget(commit)) return;
  if (state !== "missing") rmSync(p, { force: true });
  mkdirSync(dirname(p), { recursive: true });
  symlinkSync(pinTarget(commit), p);
  // the copies of the old revision's packages in node_modules must not be overwritten in place (pinned-bun-install.ts)
  clearPinnedBunCopies(root);
}

/**
 * Doctor: with modules from the pin, `.kit/pin` must point at exactly the manifest's revision (a stale link would build
 * the product against other Kit code than its pin says). Null when fine.
 */
export function pinLinkProblem(root: string, manifest: { kit: { commit: string; fromPin?: string[] } }): string | null {
  const ids = fromPinOf(manifest);
  const state = pinLinkState(root);
  if (!ids.length)
    return state === "missing"
      ? null
      : `${PIN_LINK} exists but no module comes from the pin: remove it (git rm ${PIN_LINK})`;
  const want = pinTarget(manifest.kit.commit);
  if (state !== want)
    return `${PIN_LINK} is ${state === "missing" || state === "not a link" ? state : `-> ${state}`}, the pin needs -> ${want}: run "kit update --apply-pristine --from-pin ${ids.join(",")}" at the installed commit`;
  return null;
}
