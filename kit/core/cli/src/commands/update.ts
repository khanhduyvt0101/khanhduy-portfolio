import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { str } from "../args.ts";
import { companyBlock } from "../company.ts";
import { loadConfig } from "../config.ts";
import type { Ctx } from "../ctx.ts";
import { kitFeedback } from "../feedback.ts";
import {
  fromPinOf,
  PIN_LINK,
  pinLinkState,
  pinnedPackages,
  pinPathProblems,
  pinPeers,
  rewritePinDeps,
  validFromPin,
  writePinLink,
} from "../from-pin.ts";
import { copyFile, hashFile, normalizeJson, readJson, tryReadJson, walk, writeJson } from "../fsx.ts";
import { isLocalUpstream } from "../git.ts";
import { packCopyPath } from "../install.ts";
import {
  asTagged,
  fetchKit,
  fetchRef,
  type Kit,
  loadKit,
  moduleFiles,
  selfKitRoot,
  signedKit,
  upstreamVersions,
} from "../kitsource.ts";
import { isLinked, LINKED_MODULES, moduleSource, packsDir } from "../lanes.ts";
import { checkLatestRelease, kitLatestReleaseUrl, kitUpstream, updateCheckUrl, updateLine } from "../latest-release.ts";
import { kitLicense, requireLicense } from "../license.ts";
import { syncManaged, templateDir } from "../managed.ts";
import {
  findRoot,
  hasLegacyKind,
  loadManifest,
  type Manifest,
  mergePending,
  type PendingUpdate,
  pendingOf,
  saveManifest,
} from "../manifest.ts";
import { heldEnv, holdingNotes, packCopy, releaseHeldEnv } from "../pack-env.ts";
import { buildPlan, type Plan, type PlannedChange, planData } from "../plan.ts";
import { actionRequired, EXIT, KitError, ok, type Result } from "../result.ts";
import { compareVersions, isVersion, tagHoldsLine } from "../semver.ts";
import { errorCode, kitTelemetry, sendTelemetry } from "../telemetry.ts";
import {
  importsOf,
  linkedFiles,
  PATH_MODULE,
  RUN_CLI,
  relativeImportsInto,
  thinBlockers,
  thinPrepare,
  trimmedRefs,
} from "../thin.ts";
import { kitIncludedToolKeys } from "../tools/keys.ts";

/** Where the work an update leaves for the agent is recorded. */
const PENDING = ".kit/manifest.json changes.pending";

interface Pending {
  from: string;
  to: string;
  changes: PlannedChange[];
  files: {
    path: string;
    module: string;
    local: string;
    upstream: string;
    /** Three-way inputs, repo-relative: the product file, the kit file at the installed version, at the target. */
    ours: string;
    base: string | null;
    theirs: string | null;
    changes: string[];
  }[];
  managed: { file: string; kind: string; id: string }[];
}

export interface ThreeWay {
  ours: string;
  base: string | null;
  theirs: string | null;
}

const slashes = (path: string) => path.replaceAll("\\", "/");

/**
 * For every file the agent must merge: where to read ours, base (installed kit version) and theirs (target).
 * Both kit versions are checkouts under `.kit/cache/upstream/<version>/`; base is null when it cannot be fetched.
 */
function threeWay(ctx: Ctx, root: string, manifest: Manifest, _kit: Kit, plan: Plan): Record<string, ThreeWay> {
  const files = plan.files.filter((f) => f.action === "agent");
  if (files.length === 0) return {};
  let baseKit: Kit | null = null;
  try {
    baseKit = fetchKit(root, manifest.kit, plan.from, ctx.offline);
  } catch {
    // Upstream unreachable: the agent still gets ours and theirs.
  }
  // base by the file's product path in the installed kit's own layout (a module may sit in another lane there)
  const baseFiles = new Map<string, Map<string, string>>();
  const baseOf = (module: string, path: string): string | null => {
    if (!baseKit) return null;
    let files = baseFiles.get(module);
    if (!files) {
      files = new Map(baseKit.modules.includes(module) ? moduleFiles(baseKit, module).map((f) => [f.rel, f.abs]) : []);
      baseFiles.set(module, files);
    }
    return files.get(path) ?? null;
  };
  const out: Record<string, ThreeWay> = {};
  for (const file of files) {
    const baseFile = baseOf(file.module, file.path);
    const base = baseFile && existsSync(baseFile) ? slashes(relative(root, baseFile)) : null;
    out[file.path] = { ours: file.path, base, theirs: file.source ? slashes(relative(root, file.source)) : null };
  }
  return out;
}

/**
 * The kit to update to: `--kit <dir>` or `--to <branch|commit>` (also a newer commit of the installed version), else
 * `--to <version>`, else the latest upstream tag. Null when up to date.
 */
function targetKit(ctx: Ctx, root: string, manifest: Manifest, layoutChange = false): Kit | null {
  const to = str(ctx.args, "to");
  const ref = to && !isVersion(to) ? to : undefined;
  const explicit = str(ctx.args, "kit") ?? process.env.KIT_SOURCE ?? ref;
  const { upstream, version } = manifest.kit;
  let kit: Kit;
  if (ref) {
    kit = fetchRef(root, manifest.kit, ref, ctx.offline);
  } else if (explicit) {
    kit = loadKit(resolve(explicit));
    // the re-run of an update by the target's CLI (reexec): the parent resolved a patch tag of kit.json's line
    const tagged = process.env[REEXEC] === "1" ? process.env[REEXEC_VERSION] : undefined;
    if (tagged && tagHoldsLine(tagged, kit.version) && !kit.patchNotesByCommit) kit = asTagged(kit, tagged);
  } else {
    let target = to;
    if (!target) {
      const offline = ctx.offline && !isLocalUpstream(upstream);
      const versions = offline
        ? (tryReadJson<{ versions: string[] }>(join(root, ".kit", "cache", "check.json"))?.versions ?? [])
        : upstreamVersions(manifest.kit);
      target = versions.at(-1);
    }
    const cmp = target ? compareVersions(target, version) : -1;
    // a layout switch (`--vendor`) with no newer version: exactly the installed commit (never another commit of the
    // same version, which could move the pin back); a newer version is a normal update
    if (layoutChange && cmp <= 0) kit = fetchRef(root, manifest.kit, manifest.kit.commit, ctx.offline);
    else if (!target || cmp < 1) return null;
    else kit = fetchKit(root, manifest.kit, target, ctx.offline);
  }
  // with release keys pinned in this CLI, the target is used only when signed by one of them (before any of its code
  // runs: the re-exec below starts the target's CLI); checked on every load, a cached checkout too
  signedKit(kit, root);
  // a layout switch at the installed commit keeps the recorded version (a patch tag's commit may carry an older
  // kit.json version): the same files, copied or linked
  if (layoutChange && kit.commit === manifest.kit.commit) return { ...kit, version };
  const newer = compareVersions(kit.version, version);
  // An explicit checkout of the same version at another commit is a target too: the product took the kit before
  // that version was tagged; buildPlan then offers the notes added since the installed commit.
  // A layout switch (`--vendor`) at the installed commit is a target too: the same files, copied or linked.
  return newer > 0 || (newer === 0 && (layoutChange || (explicit && kit.commit !== manifest.kit.commit))) ? kit : null;
}

function upToDate(manifest: Manifest): Result {
  return ok(
    { from: manifest.kit.version, to: manifest.kit.version, releases: [], upToDate: true },
    `kit ${manifest.kit.version} is up to date`,
  );
}

function describe(plan: Plan): string {
  const count = (action: string) => plan.files.filter((f) => f.action === action).length;
  const changes = (action: string) => plan.changes.filter((c) => c.action === action).length;
  return `kit ${plan.from} -> ${plan.to}: ${count("replace")} replace, ${count("add")} add, ${count("remove")} remove, ${count("agent")} files for the agent; changes: ${changes("script")} script, ${changes("agent")} agent, ${changes("human")} human, ${changes("optional")} optional`;
}

function planResult(plan: Plan, merge: Record<string, ThreeWay>, dryRun = false): Result {
  const data = { ...planData(plan), merge, upToDate: false, dryRun };
  const human = plan.changes.filter((c) => c.action === "human");
  if (human.length)
    return actionRequired(
      `${human.map((c) => c.id).join(", ")} touch db/env/secrets: a human must approve before applying`,
      data,
      ["kit update --apply-pristine --yes --json"],
      EXIT.human,
      describe(plan),
    );
  const agentWork = plan.changes.some((c) => c.action === "agent") || plan.files.some((f) => f.action === "agent");
  const next = ["kit update --apply-pristine --json"];
  return agentWork
    ? actionRequired("some changes need an agent after the scripted part", data, next, EXIT.ok, describe(plan))
    : ok(data, describe(plan), next);
}

/** Executes the scripted part of the plan and advances the manifest to the target version. */
function apply(root: string, manifest: Manifest, kit: Kit, plan: Plan, merge: Record<string, ThreeWay>): Pending {
  for (const file of plan.files) {
    if ((file.action === "replace" || file.action === "add") && file.source)
      copyFile(file.source, join(root, file.path));
    else if (file.action === "remove") rmSync(join(root, file.path), { force: true });
  }
  syncManaged(kit, root, manifest, true);
  const managedList = join(templateDir(kit, manifest), ".kit", "managed.json");
  if (existsSync(managedList)) {
    // The product's `skip` list survives the refresh.
    const skip = tryReadJson<{ skip?: string[] }>(join(root, ".kit", "managed.json"))?.skip;
    const list = tryReadJson<Record<string, unknown>>(managedList) ?? {};
    writeJson(join(root, ".kit", "managed.json"), skip ? { ...list, skip } : list);
  }
  for (const id of Object.keys(manifest.platforms)) {
    const pack = join(packsDir(kit.root), id, "pack.json");
    if (!existsSync(pack)) continue;
    // env declarations a human-class note of this pack changes wait for that note (pack-env.ts)
    const copy = join(root, packCopyPath(id));
    const held = packCopy(readJson(pack), tryReadJson(copy), holdingNotes(plan.changes, id), manifest.changes.applied);
    if (held) writeJson(copy, held);
    else copyFile(pack, copy);
    // packs carry no version of their own: a pack is the one in this kit version
    (manifest.platforms[id] ?? { version: kit.version, paths: {} }).version = kit.version;
  }

  // The manifest now holds the target kit's hash of every file, so a file that still differs stays "customized".
  for (const id of plan.modules) {
    const files = Object.fromEntries(
      plan.files.filter((f) => f.module === id && f.hash).map((f) => [f.path, f.hash ?? ""]),
    );
    // a linked module (thin vendoring) stays installed with no files: the pinned revision provides it
    // so does a native path module a thin product's build does not name (named later, the next update copies it)
    if (
      Object.keys(files).length === 0 &&
      !isLinked(manifest.kit.vendor, id) &&
      !(manifest.kit.vendor === "sdk" && (PATH_MODULE.test(id) || id === "channels")) &&
      !(manifest.kit.vendor === "sdk" && fromPinOf(manifest).includes(id))
    )
      delete manifest.modules[id];
    else manifest.modules[id] = { version: kit.version, files };
  }
  for (const change of plan.changes) {
    if (change.action === "script") manifest.changes.applied.push(change.id);
    // not-applicable notes (modules or packs the repo does not have) are not recorded: the installed commit already
    // marks them as seen (plan.ts notesAt), so the ledger keeps only what the repo acted on
  }
  // A renamed kit publishes one release under both tag names; from then on the product follows the new one.
  const license = kitLicense(kit.root);
  const latestReleaseUrl = kitLatestReleaseUrl(kit.root);
  const feedback = kitFeedback(kit.root);
  const includedToolKeys = kitIncludedToolKeys(kit.root);
  const telemetry = kitTelemetry(kit.root);
  // A release may move the repos made from it to a new update address, unless the owner chose one.
  const upstream = manifest.kit.upstreamChosen ? undefined : kitUpstream(kit.root);
  manifest.kit = {
    ...manifest.kit,
    ...(upstream ? { upstream } : {}),
    version: kit.version,
    tagPrefix: kit.tagPrefix,
    commit: kit.commit,
    ...(license ? { license } : {}),
    ...(latestReleaseUrl ? { latestReleaseUrl } : {}),
    ...(feedback ? { feedback } : {}),
    ...(includedToolKeys ? { includedToolKeys } : {}),
    ...(telemetry ? { telemetry } : {}),
  };
  const prior = pendingOf(root, manifest); // read before any write: unfinished work of an earlier update is kept
  // modules from the pin: the link follows the pin, product dependencies on their packages point through it (before
  // the manifest moves: a failure here leaves the old manifest)
  const pinned = manifest.kit.vendor === "sdk" ? fromPinOf(manifest) : [];
  if (pinned.length || pinLinkState(root) !== "missing") {
    rewritePinDeps(root, pinnedPackages(kit, pinned), true, pinPeers(kit, pinned));
    writePinLink(root, manifest.kit.commit, pinned);
  }
  saveManifest(root, manifest);

  const left = plan.changes.filter((c) => c.action === "agent" || c.action === "human" || c.action === "optional");
  const pending: Pending = {
    from: plan.from,
    to: plan.to,
    changes: left,
    files: plan.files
      .filter((f) => f.action === "agent")
      .map((f) => ({
        path: f.path,
        module: f.module,
        local: f.local,
        upstream: f.upstream,
        ...(merge[f.path] ?? { ours: f.path, base: null, theirs: null }),
        changes: left
          .filter(
            (c) =>
              (c.class === "core" || c.class === "agents") && (c.modules.length === 0 || c.modules.includes(f.module)),
          )
          .map((c) => c.id),
      })),
    // A managed part of a file the product does not have (an optional file) is not work left by the update.
    managed: plan.managed
      .filter((item) => item.state === "missing" && existsSync(join(root, item.file)))
      .map(({ file, kind, id }) => ({ file, kind, id })),
  };
  const closed = new Set([...manifest.changes.applied, ...Object.keys(manifest.changes.skipped)]);
  const all = mergePending(prior, pending as unknown as PendingUpdate, closed) as unknown as Pending;
  const open = all.changes.length + all.files.length + all.managed.length;
  manifest.changes.pending = open ? (all as unknown as PendingUpdate) : undefined;
  saveManifest(root, manifest);
  return all;
}

function applyResult(
  plan: Plan,
  manifest: Manifest,
  pending: Pending,
  envHeld: Record<string, { notes: string[]; names: string[] }> = {},
): Result {
  const paths = (action: string) => plan.files.filter((f) => f.action === action).map((f) => f.path);
  const brief = (c: PlannedChange) => ({
    id: c.id,
    title: c.title,
    class: c.class,
    intent: c.intent,
    verify: c.verify,
    note: c.note,
  });
  const of = (action: string) => pending.changes.filter((c) => c.action === action);
  // customized files the target ships unchanged: counted as customized by the plan, but nothing to merge (said so,
  // instead of an empty left.customized)
  const kept = plan.files
    .filter((f) => f.local === "customized" && f.upstream === "unchanged")
    .map((f) => ({ path: f.path, why: `upstream unchanged ${plan.from} -> ${plan.to}: the product's edit stays` }));
  const data = {
    from: plan.from,
    to: plan.to,
    releases: plan.releases,
    replaced: paths("replace"),
    added: paths("add"),
    removed: paths("remove"),
    managed: plan.managed.filter((item) => item.state === "updated"),
    applied: plan.changes.filter((c) => c.action === "script").map((c) => c.id),
    // not-applicable notes are neither listed nor recorded (plan.ts planData): only the count in a plan
    skipped: {},
    left: {
      customized: pending.files.filter((f) => f.local === "customized"),
      deleted: pending.files.filter((f) => f.local === "deleted"),
      changes: of("agent").map(brief),
      human: of("human").map(brief),
      optional: of("optional").map(brief),
      managed: pending.managed,
    },
    kept: { customized: kept },
    // pack env declarations waiting for a human-class note: `--done <note>` writes them, `--skip` keeps the repo's
    ...(Object.keys(envHeld).length ? { envHeld } : {}),
    manifest: { version: manifest.kit.version, commit: manifest.kit.commit },
    pendingFile: pending.changes.length + pending.files.length + pending.managed.length ? PENDING : null,
  };
  const todo = [...of("agent"), ...of("human")];
  const keptText = kept.length ? `, ${kept.length} customized files kept (upstream unchanged, nothing to merge)` : "";
  const summary = `kit ${plan.from} -> ${plan.to}: ${data.replaced.length} replaced, ${data.added.length} added, ${data.removed.length} removed, ${data.managed.length} managed parts rewritten${keptText}`;
  const openWork = todo.length + pending.files.length + pending.managed.length;
  if (openWork === 0) return ok(data, summary, ["kit gate full --json"]);
  const loose = pending.files.filter((f) => f.changes.length === 0).map((f) => f.path);
  const next = [...todo.map((c) => c.id), ...loose].map((id) => `kit update --done ${id} --json`);
  next.push("kit gate full --json");
  return actionRequired(
    `${todo.length} changes and ${pending.files.length} files need an agent (see ${PENDING})`,
    data,
    next,
    EXIT.ok,
    `${summary}; left for the agent: ${todo.map((c) => c.id).join(", ") || "files only"}`,
  );
}

/** `--done <id>` / `--skip <id> --reason <text>`: close a change the script could not apply. */
function resolveChange(
  ctx: Ctx,
  root: string,
  manifest: Manifest,
  id: string,
  skip: boolean,
  reviseSkipped: boolean,
): Result {
  const pending = pendingOf(root, manifest) as Pending | null;
  const change = pending?.changes.find((c) => c.id === id);
  // A merged file that no open change covers (a re-sync, or a file changed without a note) is closed by its path.
  const file = skip ? undefined : pending?.files.find((f) => f.path === id && f.changes.length === 0);
  if (pending && file) {
    pending.files = pending.files.filter((f) => f !== file);
    const open = pending.changes.length + pending.files.length + pending.managed.length;
    if (open) manifest.changes.pending = pending as unknown as PendingUpdate;
    else manifest.changes.pending = undefined;
    if (!ctx.dryRun) saveManifest(root, manifest);
    return ok({ id, recorded: "merged", remaining: pending.files.map((f) => f.path) }, `${id} closed; ${open} pending`);
  }
  if (!pending || !change) {
    if (reviseSkipped && Object.hasOwn(manifest.changes.skipped, id)) {
      const reason = str(ctx.args, "reason");
      if (skip && !reason) throw new KitError("--skip needs --reason <text>");
      if (skip) manifest.changes.skipped[id] = reason ?? "";
      else {
        delete manifest.changes.skipped[id];
        if (!manifest.changes.applied.includes(id)) manifest.changes.applied.push(id);
      }
      const released = skip ? [] : releaseHeldEnv(root, manifest, id, !ctx.dryRun);
      if (!ctx.dryRun) saveManifest(root, manifest);
      const recorded = skip ? "skipped" : "applied";
      return ok(
        { id, recorded, ...(released.length ? { envReleased: released } : {}) },
        `${id} recorded as ${recorded}`,
      );
    }
    if (manifest.changes.applied.includes(id) || id in manifest.changes.skipped)
      return ok({ id, already: true }, `${id} is already recorded`);
    throw new KitError(`${id} is not a pending change`, 1, { pending: pending?.changes.map((c) => c.id) ?? [] });
  }
  const reason = str(ctx.args, "reason");
  if (skip && !reason) throw new KitError("--skip needs --reason <text>");
  if (skip) manifest.changes.skipped[id] = reason ?? "";
  else manifest.changes.applied.push(id);
  // a closed note releases the pack env declarations it held; a skipped one keeps the repo's (pack-env.ts)
  const released = skip ? [] : releaseHeldEnv(root, manifest, id, !ctx.dryRun);
  pending.changes = pending.changes.filter((c) => c.id !== id);
  // A file leaves the list with the last change that concerned it; closing every change closes every file a change
  // concerned. A file no change concerns (a customized file an earlier update left) stays until `--done <path>`.
  pending.files = pending.files.filter((file) => {
    const had = file.changes.length > 0;
    const concerned = file.changes.includes(id);
    file.changes = file.changes.filter((c) => c !== id);
    if (!had || (file as { held?: boolean }).held) return true;
    return pending.changes.length > 0 && !(concerned && file.changes.length === 0);
  });
  const open = pending.changes.length + pending.files.length + pending.managed.length;
  if (open) manifest.changes.pending = pending as unknown as PendingUpdate;
  else manifest.changes.pending = undefined;
  if (!ctx.dryRun) saveManifest(root, manifest);
  const remaining = pending.changes.map((c) => c.id);
  return ok(
    { id, recorded: skip ? "skipped" : "applied", remaining, ...(released.length ? { envReleased: released } : {}) },
    `${id} recorded as ${skip ? "skipped" : "applied"}; ${remaining.length} pending`,
  );
}

/** Kit state files an older CLI may have written in another JSON layout. */
const KIT_JSON = [".kit/manifest.json", ".kit/managed.json"];
/** Set on the update the CLI hands to the target kit's CLI, so that one never hands it on again. */
const REEXEC = "KIT_UPDATE_REEXEC";
/** The version the parent resolved for the target (a patch tag may name a later patch than the checkout's kit.json). */
const REEXEC_VERSION = "KIT_UPDATE_REEXEC_VERSION";
/** The sources this CLI runs from: its own files plus the modules it imports (each found in its lane, lanes.ts). */
const CLI_MODULES = ["cli", "gates", "config"];

/** `<module>/src` of the running CLI: in a kit checkout through its lanes, in a product flat under `kit/core/`. */
function ownSources(id: string): string {
  const kit = selfKitRoot();
  return kit ? join(kit, moduleSource(kit, id), "src") : resolve(import.meta.dir, "..", "..", "..", id, "src");
}

/** The target kit's CLI entry (`host/cli`, older kits `core/cli`). */
const cliEntry = (kitRoot: string) => join(kitRoot, moduleSource(kitRoot, "cli"), "src", "main.ts");

/** True when the target kit's CLI sources differ from the running ones (the running CLI is an older vendored copy). */
function cliDiffers(kitRoot: string): boolean {
  const theirs = (id: string) => join(kitRoot, moduleSource(kitRoot, id), "src");
  if (!existsSync(cliEntry(kitRoot)) || resolve(theirs("cli")) === resolve(ownSources("cli"))) return false;
  return CLI_MODULES.some((id) => {
    const mine = walk(ownSources(id));
    const other = walk(theirs(id));
    return (
      mine.join("\n") !== other.join("\n") ||
      mine.some((file) => hashFile(join(ownSources(id), file)) !== hashFile(join(theirs(id), file)))
    );
  });
}

/**
 * Runs the same update with the target kit's CLI and exits with its result, so the files it writes (`.kit/*.json`,
 * managed parts) come from the new code. Otherwise a fix to the CLI's own writers would reach the product one
 * update late: the update that ships it is still executed by the old copy.
 */
function reexec(ctx: Ctx, root: string, kit: Kit): never {
  const flags: Record<string, string | boolean> = { ...ctx.args.flags, kit: kit.root, dir: root };
  const argv = [
    "update",
    ...ctx.args.positionals,
    ...Object.entries(flags).flatMap(([key, value]) => (value === true ? [`--${key}`] : [`--${key}`, String(value)])),
  ];
  // the target CLI is not the dispatcher's pinned revision (thin vendoring runs this CLI under KIT_PIN): its entry
  // guard would refuse it; the target was verified above (signature, commit), so it runs without that pin
  const { KIT_PIN: _pin, KIT_HOME: _home, ...env } = process.env;
  const run = spawnSync(process.execPath, [cliEntry(kit.root), ...argv], {
    cwd: process.cwd(),
    env: { ...env, [REEXEC]: "1", [REEXEC_VERSION]: kit.version },
    stdio: "inherit",
  });
  process.exit(run.status ?? EXIT.internal);
}

export async function update(ctx: Ctx): Promise<Result> {
  const root = findRoot(ctx.args);
  const manifest = loadManifest(root);
  // `--check`: one public GET of the configured latest-release URL. Silent unless a newer version exists.
  if (ctx.args.flags.check === true) {
    const check = await checkLatestRelease(updateCheckUrl(manifest.kit), manifest.kit.version, ctx.offline);
    const line = updateLine(check);
    return ok({ ...check }, line ?? "", line ? ["kit update --plan --json"] : []);
  }
  // `--update-check off|on`: the owner's switch for the update check, kept in the manifest across updates.
  const switchCheck = str(ctx.args, "update-check");
  if (switchCheck !== undefined) {
    if (switchCheck !== "off" && switchCheck !== "on")
      throw new KitError(`--update-check takes off or on, not ${switchCheck}`);
    const { updateCheck: _was, ...rest } = manifest.kit;
    const kit = switchCheck === "off" ? { ...rest, updateCheck: false as const } : rest;
    if (!ctx.dryRun) saveManifest(root, { ...manifest, kit });
    return ok({ updateCheck: switchCheck }, `update check ${switchCheck}`);
  }
  // `--set-upstream <url|path>`: where this repo fetches kit updates from, changed in the manifest only.
  const setUpstream = str(ctx.args, "set-upstream")?.trim();
  if (setUpstream) {
    const before = manifest.kit.upstream;
    if (!ctx.dryRun && (before !== setUpstream || !manifest.kit.upstreamChosen))
      saveManifest(root, { ...manifest, kit: { ...manifest.kit, upstream: setUpstream, upstreamChosen: true } });
    return ok({ upstream: setUpstream, before }, `kit updates now come from ${setUpstream}`, [
      "kit update --plan --json",
    ]);
  }
  // A kit with a licence configuration refuses to update without a valid licence (checked once per update).
  if (process.env[REEXEC] !== "1") await requireLicense(root, manifest.kit.license ?? null, ctx.offline);
  const done = str(ctx.args, "done");
  const skip = str(ctx.args, "skip");
  if (done || skip) {
    const { config } = await loadConfig(root);
    return resolveChange(
      ctx,
      root,
      manifest,
      done ?? skip ?? "",
      Boolean(skip),
      config.update?.reviseSkippedNotes === true,
    );
  }
  const wantsApply = ctx.args.flags["apply-pristine"] === true;
  // `--vendor sdk|full`: thin vendoring on (runner, CLI, gates, Kit docs and skills from the pinned revision on the
  // host, lanes.ts LINKED_MODULES) or off. Applied with the plan below; at the installed commit pass `--to <commit>`.
  const vendor = str(ctx.args, "vendor");
  if (vendor !== undefined) {
    if (vendor !== "sdk" && vendor !== "full") throw new KitError(`--vendor takes sdk or full, not ${vendor}`);
    if (vendor === "sdk" && manifest.kind === "platform")
      throw new KitError("--vendor sdk is for products; the platform repo keeps its vendored Kit");
  }
  if (!wantsApply && ctx.args.flags.plan !== true)
    throw new KitError(
      "usage: kit update --plan | --apply-pristine | --check | --done <id> | --skip <id> --reason <text>",
    );

  const writes = wantsApply && !ctx.dryRun;
  // Opt-in usage events (telemetry.ts): an applied or failed update, with the failed step; nothing when not opted in.
  const from = manifest.kit.version;
  const at: UpdateStep = { step: "fetch", startedAt: Date.now() };
  try {
    return await planOrApply(
      ctx,
      root,
      manifest,
      wantsApply,
      at,
      vendor as "sdk" | "full" | undefined,
      str(ctx.args, "from-pin"),
    );
  } catch (error) {
    if (writes)
      sendTelemetry(
        "kit_update_failed",
        { from_version: from, to_version: at.target, step: at.step, error_code: errorCode(error) },
        { root },
      );
    throw error;
  }
}

/** Where an update is (for the failed-update event): fetch, plan or apply, and the version it goes to. */
interface UpdateStep {
  step: "fetch" | "plan" | "apply";
  startedAt: number;
  target?: string;
}

/**
 * Thin vendoring runs the pinned revision only (kit-release installs it by commit from the Kit upstream): the target
 * must be a git checkout of its own (not a tree that inherits an enclosing repo's HEAD) at a full commit. Checked
 * before any product write.
 */
export function thinTarget(kit: Pick<Kit, "root" | "commit">): void {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: kit.root, encoding: "utf8" });
  const own = top.status === 0 && realpathSync(top.stdout.trim()) === realpathSync(kit.root);
  if (!own || !/^[0-9a-f]{40}$/.test(kit.commit ?? ""))
    throw new KitError(
      `thin vendoring (kit.vendor "sdk") needs a Kit target that is its own git checkout at a full commit (${kit.root}): update from a Kit clone or tag`,
    );
  // the host installs the committed tree of that commit: a checkout with local changes would split the product
  const dirty = spawnSync("git", ["status", "--porcelain", "--untracked-files=normal"], {
    cwd: kit.root,
    encoding: "utf8",
  });
  if (dirty.status !== 0 || dirty.stdout.trim())
    throw new KitError(
      `thin vendoring needs a clean Kit checkout (${kit.root} has local changes): commit or stash them`,
    );
}

const LAUNCHER = "kit/core/config/bin/kit.ts";

/**
 * Thin vendoring checks of an apply, before any product write. Into or within thin: the product runs no non-entry
 * runner/CLI file directly and imports none, and the launcher and every entry stub end up exactly as the target ships
 * them (a local launcher or stub that stays as it is would break every stub). Out of thin (`--vendor full`): every
 * stub is still pristine, so apply restores the real files.
 */
function thinChecks(
  root: string,
  plan: Plan,
  kit: Kit,
  wasThin: boolean,
  nowThin: boolean,
  fromPin: readonly string[] = [],
  wasFromPin: readonly string[] = [],
): void {
  // modules from the pin: a file the product keeps may not reach into one by a relative path (the copy is gone), and
  // the link must be ours to move
  if (nowThin && fromPin.length) {
    const kept = plan.files.filter(
      (f) => !fromPin.includes(f.module) && f.action !== "remove" && /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(f.path),
    );
    const into = relativeImportsInto(
      kept.map((f) => ({
        rel: f.path,
        abs: f.action === "add" || f.action === "replace" ? (f.source as string) : join(root, f.path),
      })),
      fromPin.map((id) => `kit/core/${id}/`),
    );
    if (into.length)
      throw new KitError(
        `--from-pin: these Kit files the product keeps import a module from the pin by a relative path; take that module from the pin too (or keep the other vendored): ${into.join(", ")}`,
      );
  }
  if (fromPin.length || wasFromPin.length) {
    const st = pinLinkState(root);
    if (st === "not a link") throw new KitError(`${PIN_LINK} exists and is not a symlink: move it away first`);
    // product paths into a removed copy, or through the link into a module copied again
    const paths = pinPathProblems(root, kit, nowThin ? fromPin : [], wasFromPin);
    if (paths.length)
      throw new KitError(
        `--from-pin: these product files name paths the switch removes; reach a module from the pin as .kit/pin/core/<module>/..., a copied one as kit/core/<module>/... first: ${paths.join(", ")}`,
      );
    // dependency rewrite checked before any write (peers of a pinned package must come from the pin too)
    if (nowThin) rewritePinDeps(root, pinnedPackages(kit, fromPin), false, pinPeers(kit, fromPin));
  }
  const linked = (f: { module: string; path: string }) =>
    (LINKED_MODULES as readonly string[]).includes(f.module) || f.path === LAUNCHER;
  const stays = (f: { action: string }) => f.action === "none" || f.action === "agent";
  // a file the target ships that stays as it is must be exactly the target's (missing counts as different)
  const differs = (f: { path: string; hash: string | null }) =>
    f.hash !== null && (!existsSync(join(root, f.path)) || hashFile(join(root, f.path)) !== f.hash);
  if (nowThin) {
    const entries = new Set(
      LINKED_MODULES.flatMap((id) => (kit.modules.includes(id) ? linkedFiles(kit, id) : [])).map((f) => f.rel),
    );
    // the Kit's own skills (removed); product skills under .agents/skills stay
    const kitSkills = new Set(
      plan.files.map((f) => /^\.agents\/skills\/([^/]+)\//.exec(f.path)?.[1]).filter((n): n is string => Boolean(n)),
    );
    // the source set after apply: removed files no longer count, added/replaced files of retained modules do
    // (a file the apply removes or replaces is judged by its target content, scanned below)
    const removed = new Set(
      plan.files
        .filter((f) => f.action === "remove" || f.action === "replace" || f.action === "add")
        .map((f) => f.path),
    );
    // files a retained module's thin copy leaves out (tests, fixtures, docs) that product files still name
    const trimmed = plan.files.filter((f) => f.action === "remove" && !linked(f)).map((f) => f.path);
    const named = trimmedRefs(root, trimmed);
    if (named.length)
      throw new KitError(
        `--vendor sdk: these product files name Kit files the update removes (tests, fixtures, docs or unused package entry points the thin copy leaves out, or a module from the pin): import an entry point by its package name and run "kit update --apply-pristine --vendor sdk", read them from $KIT_HOME, reach a module from the pin through .kit/pin/core/..., or copy them into the product first: ${named.join(", ")}`,
      );
    const blockers = [
      ...thinBlockers(root, entries, kitSkills).filter(
        (b) => !removed.has(b.replace(/(:\d+)?( scripts\.\S+| \(.*\))?$/, "")),
      ),
      ...plan.files
        .filter((f) => !linked(f) && (f.action === "add" || f.action === "replace") && f.source)
        .flatMap((f) =>
          /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(f.path)
            ? importsOf(f.path, readFileSync(f.source as string, "utf8"))
            : [],
        ),
    ];
    if (blockers.length)
      throw new KitError(
        `--vendor sdk: these run or import a Kit runner/CLI file that is not an entry point stub (move them to \`bun kit/core/config/bin/kit.ts kit/core/...\`, store adapters to \`bun kit/core/cli/src/main.ts channel <adapter> ...\`, or product code first): ${blockers.join(", ")}`,
      );
    const kept = plan.files.filter((f) => linked(f) && (f.action === "agent" || (stays(f) && differs(f))));
    if (kept.length)
      throw new KitError(
        `thin vendoring: these Kit files differ from what the target ships and would stay; restore them (move a product tweak out first): ${kept.map((f) => f.path).join(", ")}`,
      );
    const lf = plan.files.find((f) => f.path === LAUNCHER);
    const present = existsSync(join(root, LAUNCHER))
      ? lf?.action !== "remove"
      : lf?.action === "add" || lf?.action === "replace";
    if (!present)
      throw new KitError(
        `thin vendoring needs ${LAUNCHER} after the update: restore it (git checkout -- ${LAUNCHER}) and run again`,
      );
  } else if (wasThin) {
    // a command stub (thin.ts commandStubText) changed locally blocks its real file the same way
    // (a stub on disk: its text says so, or it imports the launcher and calls forward(); the recorded hash cannot tell
    // an edited stub from an edited real command)
    const stub = (f: { path: string }) =>
      RUN_CLI.test(f.path) &&
      existsSync(join(root, f.path)) &&
      /Kit thin vendoring|from\s+["'](?:\.\.?\/)+(?:kit\/)?(?:core\/)?config\/bin\/kit\.ts["'][\s\S]*\bforward\(/.test(
        readFileSync(join(root, f.path), "utf8"),
      );
    const kept = plan.files.filter((f) => (linked(f) && f.action === "agent") || (stub(f) && stays(f)));
    if (kept.length)
      throw new KitError(
        `--vendor full: these stubs were changed locally and would block the real files; restore them first: ${kept.map((f) => f.path).join(", ")}`,
      );
  }
}

async function planOrApply(
  ctx: Ctx,
  root: string,
  manifest: Manifest,
  wantsApply: boolean,
  at: UpdateStep,
  vendorSwitch?: "sdk" | "full",
  fromPinSwitch?: string,
): Promise<Result> {
  const writes = wantsApply && !ctx.dryRun;
  const kit = targetKit(ctx, root, manifest, vendorSwitch !== undefined || fromPinSwitch !== undefined);
  at.target = kit?.version;
  // thin vendoring (now or after this switch): the target is checked before any product write
  const thin = vendorSwitch ? vendorSwitch === "sdk" : manifest.kit.vendor === "sdk";
  if (kit && thin) thinTarget(kit);
  if (kit && writes && process.env[REEXEC] !== "1" && cliDiffers(kit.root)) reexec(ctx, root, kit);
  // One-time rewrite of the pre-rename kind "hq" (note 0.1.0-077); the plan reports it as pending.
  const kindRenamed = hasLegacyKind(root);
  if (kindRenamed && writes) saveManifest(root, manifest);
  const migrated = kindRenamed ? ["kind: hq -> platform"] : undefined;
  const { config } = await loadConfig(root);
  const wasThin = manifest.kit.vendor === "sdk";
  // The layout switch is staged on the manifest that plans and applies (saved by apply only, after every check).
  const wasFromPin = manifest.kit.vendor === "sdk" ? fromPinOf(manifest) : [];
  if (kit && vendorSwitch) {
    const { vendor: _was, ...rest } = manifest.kit;
    manifest.kit = vendorSwitch === "sdk" ? { ...rest, vendor: "sdk" } : rest;
  }
  // `--from-pin <modules|none>`: which modules come from the pin (from-pin.ts); off with full vendoring
  if (kit && fromPinSwitch !== undefined) {
    if (manifest.kit.vendor !== "sdk") throw new KitError("--from-pin needs thin vendoring (kit.vendor sdk)");
    const ids =
      fromPinSwitch === "none" ? [] : validFromPin(kit, fromPinSwitch.split(","), Object.keys(manifest.modules));
    const { fromPin: _was, ...rest } = manifest.kit;
    manifest.kit = ids.length ? { ...rest, fromPin: ids } : rest;
  }
  if (manifest.kit.vendor !== "sdk" && manifest.kit.fromPin) {
    const { fromPin: _was, ...rest } = manifest.kit;
    manifest.kit = rest;
  }
  // the selection holds for every target (a later Kit may make a module impossible to take from the pin)
  if (kit && fromPinSwitch === undefined && fromPinOf(manifest).length)
    validFromPin(kit, fromPinOf(manifest), Object.keys(manifest.modules));
  const plan = kit ? buildPlan(root, manifest, kit, config.update?.replacedPlatforms) : null;
  const applying =
    kit !== null && plan !== null && writes && !(plan.changes.some((c) => c.action === "human") && !ctx.yes);
  // every thin-vendoring check runs before the first product write (the company block included)
  if (applying && (wasThin || manifest.kit.vendor === "sdk"))
    thinChecks(root, plan, kit, wasThin, manifest.kit.vendor === "sdk", fromPinOf(manifest), wasFromPin);
  // The company block comes from the platform repo, so it is refreshed even when the kit itself is up to date.
  const company = companyBlock(root, config, writes);
  const withCompany = (result: Result): Result => ({
    ...result,
    data: { ...result.data, company, ...(migrated ? { migrated } : {}) },
  });
  if (!kit || !plan) {
    // Kit state an older CLI wrote in another layout is rewritten even when there is nothing to update.
    const normalized = writes ? KIT_JSON.filter((file) => normalizeJson(join(root, file))) : [];
    const result = upToDate(manifest);
    return withCompany(normalized.length ? { ...result, data: { ...result.data, normalized } } : result);
  }
  at.step = "plan";
  const merge = threeWay(ctx, root, manifest, kit, plan);
  if (!wantsApply || ctx.dryRun) return withCompany(planResult(plan, merge, wantsApply));
  const human = plan.changes.filter((c) => c.action === "human");
  if (human.length && !ctx.yes) return withCompany(planResult(plan, merge));
  if (manifest.kit.vendor === "sdk") thinPrepare(root, true);
  at.step = "apply";
  const pending = apply(root, manifest, kit, plan, merge);
  sendTelemetry(
    "kit_update_applied",
    {
      from_version: plan.from,
      to_version: plan.to,
      conflicts: pending.files.length + pending.changes.length + pending.managed.length,
      duration_s: (Date.now() - at.startedAt) / 1000,
    },
    { root },
  );
  return withCompany(applyResult(plan, manifest, pending, heldEnv(root, manifest)));
}
