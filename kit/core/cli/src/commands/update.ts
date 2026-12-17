import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { str } from "../args.ts";
import { companyBlock } from "../company.ts";
import { loadConfig } from "../config.ts";
import type { Ctx } from "../ctx.ts";
import { kitFeedback } from "../feedback.ts";
import { copyFile, hashFile, normalizeJson, tryReadJson, walk, writeJson } from "../fsx.ts";
import { isLocalUpstream } from "../git.ts";
import { packCopyPath } from "../install.ts";
import { asTagged, fetchKit, fetchRef, type Kit, loadKit, signedKit, upstreamVersions } from "../kitsource.ts";
import { checkLatestRelease, kitLatestReleaseUrl, kitUpstream, updateCheckUrl, updateLine } from "../latest-release.ts";
import { kitLicense, requireLicense } from "../license.ts";
import { syncManaged, templateDir } from "../managed.ts";
import { findRoot, hasLegacyKind, loadManifest, type Manifest, saveManifest } from "../manifest.ts";
import { buildPlan, type Plan, type PlannedChange, planData } from "../plan.ts";
import { actionRequired, EXIT, KitError, ok, type Result } from "../result.ts";
import { compareVersions, isVersion, tagHoldsLine } from "../semver.ts";
import { errorCode, kitTelemetry, sendTelemetry } from "../telemetry.ts";
import { kitIncludedToolKeys } from "../tools/keys.ts";

const PENDING = ".kit/update-pending.json";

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
function threeWay(ctx: Ctx, root: string, manifest: Manifest, kit: Kit, plan: Plan): Record<string, ThreeWay> {
  const files = plan.files.filter((f) => f.action === "agent");
  if (files.length === 0) return {};
  let baseRoot: string | null = null;
  try {
    baseRoot = fetchKit(root, manifest.kit, plan.from, ctx.offline).root;
  } catch {
    // Upstream unreachable: the agent still gets ours and theirs.
  }
  const out: Record<string, ThreeWay> = {};
  for (const file of files) {
    const inKit = file.source ? relative(kit.root, file.source) : null;
    const base =
      baseRoot && inKit && existsSync(join(baseRoot, inKit)) ? slashes(relative(root, join(baseRoot, inKit))) : null;
    out[file.path] = { ours: file.path, base, theirs: file.source ? slashes(relative(root, file.source)) : null };
  }
  return out;
}

/**
 * The kit to update to: `--kit <dir>` or `--to <branch|commit>` (also a newer commit of the installed version), else
 * `--to <version>`, else the latest upstream tag. Null when up to date.
 */
function targetKit(ctx: Ctx, root: string, manifest: Manifest): Kit | null {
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
    if (!target || compareVersions(target, version) <= 0) return null;
    kit = fetchKit(root, manifest.kit, target, ctx.offline);
  }
  // with release keys pinned in this CLI, the target is used only when signed by one of them (before any of its code
  // runs: the re-exec below starts the target's CLI); checked on every load, a cached checkout too
  signedKit(kit, root);
  const newer = compareVersions(kit.version, version);
  // An explicit checkout of the same version at another commit is a target too: the product took the kit before
  // that version was tagged; buildPlan then offers the notes added since the installed commit.
  return newer > 0 || (explicit && newer === 0 && kit.commit !== manifest.kit.commit) ? kit : null;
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
    const pack = join(kit.root, "platforms", id, "pack.json");
    const version = tryReadJson<{ version: string }>(pack)?.version;
    if (!version) continue;
    copyFile(pack, join(root, packCopyPath(id)));
    (manifest.platforms[id] ?? { version, paths: {} }).version = version;
  }

  // The manifest now holds the target kit's hash of every file, so a file that still differs stays "customized".
  for (const id of plan.modules) {
    const files = Object.fromEntries(
      plan.files.filter((f) => f.module === id && f.hash).map((f) => [f.path, f.hash ?? ""]),
    );
    if (Object.keys(files).length === 0) delete manifest.modules[id];
    else manifest.modules[id] = { version: kit.version, files };
  }
  for (const change of plan.changes) {
    if (change.action === "script") manifest.changes.applied.push(change.id);
    else if (change.action === "not-applicable") manifest.changes.skipped[change.id] = change.note;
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
  const open = pending.changes.length + pending.files.length + pending.managed.length;
  if (open) writeJson(join(root, PENDING), pending);
  else rmSync(join(root, PENDING), { force: true });
  return pending;
}

function applyResult(plan: Plan, manifest: Manifest, pending: Pending): Result {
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
  const data = {
    from: plan.from,
    to: plan.to,
    releases: plan.releases,
    replaced: paths("replace"),
    added: paths("add"),
    removed: paths("remove"),
    managed: plan.managed.filter((item) => item.state === "updated"),
    applied: plan.changes.filter((c) => c.action === "script").map((c) => c.id),
    skipped: Object.fromEntries(plan.changes.filter((c) => c.action === "not-applicable").map((c) => [c.id, c.note])),
    left: {
      customized: pending.files.filter((f) => f.local === "customized"),
      deleted: pending.files.filter((f) => f.local === "deleted"),
      changes: of("agent").map(brief),
      human: of("human").map(brief),
      optional: of("optional").map(brief),
      managed: pending.managed,
    },
    manifest: { version: manifest.kit.version, commit: manifest.kit.commit },
    pendingFile: pending.changes.length + pending.files.length + pending.managed.length ? PENDING : null,
  };
  const todo = [...of("agent"), ...of("human")];
  const summary = `kit ${plan.from} -> ${plan.to}: ${data.replaced.length} replaced, ${data.added.length} added, ${data.removed.length} removed, ${data.managed.length} managed parts rewritten`;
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
  const pending = tryReadJson<Pending>(join(root, PENDING));
  const change = pending?.changes.find((c) => c.id === id);
  // A merged file that no open change covers (a re-sync, or a file changed without a note) is closed by its path.
  const file = skip ? undefined : pending?.files.find((f) => f.path === id && f.changes.length === 0);
  if (pending && file) {
    pending.files = pending.files.filter((f) => f !== file);
    const open = pending.changes.length + pending.files.length + pending.managed.length;
    if (!ctx.dryRun && open) writeJson(join(root, PENDING), pending);
    else if (!ctx.dryRun) rmSync(join(root, PENDING), { force: true });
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
      if (!ctx.dryRun) saveManifest(root, manifest);
      const recorded = skip ? "skipped" : "applied";
      return ok({ id, recorded }, `${id} recorded as ${recorded}`);
    }
    if (manifest.changes.applied.includes(id) || id in manifest.changes.skipped)
      return ok({ id, already: true }, `${id} is already recorded`);
    throw new KitError(`${id} is not a pending change`, 1, { pending: pending?.changes.map((c) => c.id) ?? [] });
  }
  const reason = str(ctx.args, "reason");
  if (skip && !reason) throw new KitError("--skip needs --reason <text>");
  if (skip) manifest.changes.skipped[id] = reason ?? "";
  else manifest.changes.applied.push(id);
  pending.changes = pending.changes.filter((c) => c.id !== id);
  // A file leaves the list with the last change that concerned it; closing every change closes every file.
  pending.files = pending.files.filter((file) => {
    const concerned = file.changes.includes(id);
    file.changes = file.changes.filter((c) => c !== id);
    return pending.changes.length > 0 && !(concerned && file.changes.length === 0);
  });
  const open = pending.changes.length + pending.files.length + pending.managed.length;
  if (!ctx.dryRun) {
    saveManifest(root, manifest);
    if (open) writeJson(join(root, PENDING), pending);
    else rmSync(join(root, PENDING), { force: true });
  }
  const remaining = pending.changes.map((c) => c.id);
  return ok(
    { id, recorded: skip ? "skipped" : "applied", remaining },
    `${id} recorded as ${skip ? "skipped" : "applied"}; ${remaining.length} pending`,
  );
}

/** Kit state files an older CLI may have written in another JSON layout. */
const KIT_JSON = [".kit/manifest.json", ".kit/managed.json", PENDING];
/** Set on the update the CLI hands to the target kit's CLI, so that one never hands it on again. */
const REEXEC = "KIT_UPDATE_REEXEC";
/** The version the parent resolved for the target (a patch tag may name a later patch than the checkout's kit.json). */
const REEXEC_VERSION = "KIT_UPDATE_REEXEC_VERSION";
/** The sources this CLI runs from: its own files plus the core modules it imports. */
const CLI_DIRS = ["cli/src", "gates/src", "config/src"];

/** True when the target kit's CLI sources differ from the running ones (the running CLI is an older vendored copy). */
function cliDiffers(kitRoot: string): boolean {
  const self = resolve(import.meta.dir, "..", "..", "..");
  const theirs = join(kitRoot, "core");
  if (!existsSync(join(theirs, "cli", "src", "main.ts")) || resolve(theirs) === self) return false;
  return CLI_DIRS.some((dir) => {
    const mine = walk(join(self, dir));
    const other = walk(join(theirs, dir));
    return (
      mine.join("\n") !== other.join("\n") ||
      mine.some((file) => hashFile(join(self, dir, file)) !== hashFile(join(theirs, dir, file)))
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
  const run = spawnSync(process.execPath, [join(kit.root, "core", "cli", "src", "main.ts"), ...argv], {
    cwd: process.cwd(),
    env: { ...process.env, [REEXEC]: "1", [REEXEC_VERSION]: kit.version },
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
  if (!wantsApply && ctx.args.flags.plan !== true)
    throw new KitError(
      "usage: kit update --plan | --apply-pristine | --check | --done <id> | --skip <id> --reason <text>",
    );

  const writes = wantsApply && !ctx.dryRun;
  // Opt-in usage events (telemetry.ts): an applied or failed update, with the failed step; nothing when not opted in.
  const from = manifest.kit.version;
  const at: UpdateStep = { step: "fetch", startedAt: Date.now() };
  try {
    return await planOrApply(ctx, root, manifest, wantsApply, at);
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

async function planOrApply(
  ctx: Ctx,
  root: string,
  manifest: Manifest,
  wantsApply: boolean,
  at: UpdateStep,
): Promise<Result> {
  const writes = wantsApply && !ctx.dryRun;
  const kit = targetKit(ctx, root, manifest);
  at.target = kit?.version;
  if (kit && writes && process.env[REEXEC] !== "1" && cliDiffers(kit.root)) reexec(ctx, root, kit);
  // One-time rewrite of the pre-rename kind "hq" (note 0.1.0-077); the plan reports it as pending.
  const kindRenamed = hasLegacyKind(root);
  if (kindRenamed && writes) saveManifest(root, manifest);
  const migrated = kindRenamed ? ["kind: hq -> platform"] : undefined;
  // The company block comes from the platform repo, so it is refreshed even when the kit itself is up to date.
  const { config } = await loadConfig(root);
  const company = companyBlock(root, config, writes);
  const withCompany = (result: Result): Result => ({
    ...result,
    data: { ...result.data, company, ...(migrated ? { migrated } : {}) },
  });
  if (!kit) {
    // Kit state an older CLI wrote in another layout is rewritten even when there is nothing to update.
    const normalized = writes ? KIT_JSON.filter((file) => normalizeJson(join(root, file))) : [];
    const result = upToDate(manifest);
    return withCompany(normalized.length ? { ...result, data: { ...result.data, normalized } } : result);
  }
  at.step = "plan";
  const plan = buildPlan(root, manifest, kit, config.update?.replacedPlatforms);
  const merge = threeWay(ctx, root, manifest, kit, plan);
  if (!wantsApply || ctx.dryRun) return withCompany(planResult(plan, merge, wantsApply));
  const human = plan.changes.filter((c) => c.action === "human");
  if (human.length && !ctx.yes) return withCompany(planResult(plan, merge));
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
  return withCompany(applyResult(plan, manifest, pending));
}
