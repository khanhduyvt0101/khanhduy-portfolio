import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { listFiles } from "../../../gates/src/index.ts";
import fleetSchema from "../../schemas/fleet.schema.json" with { type: "json" };
import packSchema from "../../schemas/pack.schema.json" with { type: "json" };
import { AGENTS_MAX_BYTES } from "../agents-budget.ts";
import { str } from "../args.ts";
import { loadConfig } from "../config.ts";
import type { Ctx } from "../ctx.ts";
import { frozenSdkMessage, frozenSdks } from "../frozen-sdk-lint.ts";
import { readText, tryReadJson } from "../fsx.ts";
import { packCopyPath } from "../install.ts";
import { checkLatestRelease, updateCheckUrl, updateLine } from "../latest-release.ts";
import { checkLicense, LICENSE_FILE, licenseFailure, licenseOk } from "../license.ts";
import { extractBlocks, type ManagedList } from "../managed.ts";
import { drift, findRoot, loadManifest, type Manifest, pendingOf } from "../manifest.ts";
import { EXIT, fail, KitError, ok, type Result } from "../result.ts";
import { countLines, productSources } from "../sources.ts";
import { type Schema, validate } from "../validate.ts";
import { deployWithoutRollout, hasWorkerConfig, healthWithoutVersion } from "./adopt-checks.ts";
import { checkEnvSchema, checkStores } from "./doctor-appcore.ts";
import {
  checkAdoptDebt,
  checkAutopilot,
  checkEnforcement,
  checkPinLink,
  checkTrackedMap,
  checkWatchKeys,
  checkWiring,
} from "./doctor-checks.ts";
import { checkEnvironments, checkForeignNonprod } from "./doctor-env.ts";
import { checkForge } from "./doctor-forge.ts";
import { releaseChecks } from "./doctor-release.ts";
import { checkReleaseFlows } from "./doctor-release-flows.ts";
import { checkRunnerEnvFiles } from "./doctor-runner-env.ts";
import { newCounts, readBaseline, score, writeBaseline } from "./doctor-score.ts";
import { checkEngineering, checkSecurity } from "./doctor-standards.ts";
import { checkIndexes, checkLessons, checkSigningKeys } from "./doctor-store.ts";
import { supportReport } from "./doctor-support.ts";
import { type Fleet, fleetProblems } from "./fleet.ts";
import { collectSteps } from "./gate.ts";

export interface Finding {
  id: string;
  severity: "error" | "warn" | "info";
  path?: string;
  message: string;
}

function checkCore(root: string, manifest: Manifest, findings: Finding[]) {
  const notes = readText(join(root, ".kit", "customizations.md"));
  if (notes === null)
    findings.push({
      id: "customizations-missing",
      severity: "warn",
      path: ".kit/customizations.md",
      message: "file is missing",
    });
  const modules = drift(root, manifest);
  for (const [id, module] of Object.entries(modules)) {
    for (const path of module.customized) {
      const documented = notes?.includes(path) ?? false;
      findings.push({
        id: documented ? "core-customized" : "customization-undocumented",
        severity: documented ? "info" : "warn",
        path,
        message: documented
          ? `customized (module ${id})`
          : `customized (module ${id}) but not explained in .kit/customizations.md`,
      });
    }
    for (const path of module.deleted)
      findings.push({ id: "core-deleted", severity: "warn", path, message: `deleted (module ${id})` });
  }
  return modules;
}

function checkDocs(root: string, manifest: Manifest, findings: Finding[]) {
  const agents = join(root, "AGENTS.md");
  if (!existsSync(agents))
    findings.push({ id: "agents-missing", severity: "error", path: "AGENTS.md", message: "file is missing" });
  else {
    const bytes = statSync(agents).size;
    if (bytes > AGENTS_MAX_BYTES)
      findings.push({
        id: "agents-too-large",
        severity: "error",
        path: "AGENTS.md",
        message: `${bytes} bytes; the limit is ${AGENTS_MAX_BYTES}. Move detail into package AGENTS.md files or skills`,
      });
  }
  const claude = readText(join(root, "CLAUDE.md"));
  if (claude !== null && claude.trim() !== "@AGENTS.md")
    findings.push({
      id: "claude-md",
      severity: "warn",
      path: "CLAUDE.md",
      message: "should be the single line @AGENTS.md",
    });
  const rgignore = readText(join(root, ".rgignore"));
  if (rgignore === null)
    findings.push({
      id: "rgignore-missing",
      severity: "error",
      path: ".rgignore",
      message: "file is missing: agents will search kit/core and generated files",
    });
  else if (manifest.kind !== "platform" && !/^\/?kit\/core\/?$/m.test(rgignore))
    findings.push({ id: "rgignore-core", severity: "warn", path: ".rgignore", message: "does not list kit/core" });

  const managed = tryReadJson<ManagedList>(join(root, ".kit", "managed.json"));
  for (const file of managed?.blocks ?? []) {
    const text = readText(join(root, file));
    if (text === null || extractBlocks(text).size === 0)
      findings.push({
        id: "managed-missing",
        severity: "warn",
        path: file,
        message: "managed block markers are missing; kit update cannot rewrite it",
      });
  }
  if (pendingOf(root, manifest))
    findings.push({
      id: "update-pending",
      severity: "warn",
      path: ".kit/manifest.json",
      message: "a kit update has changes left for the agent",
    });
}

function checkPlatforms(root: string, manifest: Manifest, findings: Finding[]) {
  for (const [id, platform] of Object.entries(manifest.platforms)) {
    const copy = tryReadJson<{ requires?: { packs?: string[] } }>(join(root, packCopyPath(id)));
    if (!copy)
      findings.push({
        id: "pack-copy-missing",
        severity: "error",
        path: packCopyPath(id),
        message: `gates of platform ${id} cannot run without it`,
      });
    const invalid = copy ? validate(copy, packSchema as Schema) : [];
    if (invalid.length)
      findings.push({
        id: "pack-invalid",
        severity: "error",
        path: packCopyPath(id),
        message: `${invalid.slice(0, 3).join("; ")} (pack.schema.json; kit update refreshes the copy)`,
      });
    for (const need of copy?.requires?.packs ?? []) {
      const [packId = "", key] = need.split(":");
      if (!manifest.platforms[packId] || (key !== undefined && !manifest.platforms[packId]?.paths[key]))
        findings.push({
          id: "pack-requires-missing",
          severity: "error",
          path: packCopyPath(id),
          message: `platform ${id} needs ${need}: kit add platform ${packId}`,
        });
    }
    for (const [key, path] of Object.entries(platform.paths))
      if (!existsSync(join(root, path)))
        findings.push({
          id: "pack-path-missing",
          severity: "error",
          path,
          message: `package ${id}.${key} is recorded here but the directory is gone`,
        });
  }
}

/**
 * Registry UI copied as published (shadcn and other registries: `shadcn add` re-syncs it) lives in the `ui` alias
 * directory of each `components.json`, one subfolder per third-party registry. It is not hand-written: no size check.
 */
export function registryUiDirs(root: string, files: string[]): string[] {
  return files
    .filter((file) => /(^|\/)components\.json$/.test(file))
    .flatMap((file) => {
      const ui = tryReadJson<{ aliases?: { ui?: string } }>(join(root, file))?.aliases?.ui;
      if (!ui) return [];
      const pkg = dirname(file);
      const rest = ui.replace(/^[~@#]\//, "");
      const dir = ["", "app/", "src/"].map((base) => join(pkg, base, rest)).find((d) => existsSync(join(root, d)));
      return dir ? [`${dir.replace(/\\/g, "/")}/**`] : [];
    });
}

export function findLongFiles(root: string, maxLines: number, extraIgnore: string[], findings: Finding[]) {
  const rgignore = readText(join(root, ".rgignore"));
  const files = listFiles(root);
  const ignore = [...extraIgnore, ...registryUiDirs(root, files), "**/*.d.ts"];
  for (const file of productSources(files, rgignore, ignore)) {
    const lines = countLines(readFileSync(join(root, file), "utf8"));
    if (lines > maxLines)
      findings.push({
        id: "file-too-long",
        severity: "warn",
        path: file,
        message: `${lines} lines; keep hand-written files under ${maxLines}`,
      });
  }
}

function checkFleet(ctx: Ctx, root: string, manifest: Manifest, configured: string | undefined, findings: Finding[]) {
  // A platform repo holds the fleet file itself: always validate it (the fleet commands refuse an invalid one).
  const own = manifest.kind === "platform" && existsSync(join(root, "fleet.json")) ? "fleet.json" : undefined;
  const location = str(ctx.args, "fleet") ?? process.env.KIT_FLEET ?? configured ?? own;
  if (!location) return null;
  const file = resolve(root, location);
  const fleet = tryReadJson<Fleet>(file);
  if (!fleet) {
    findings.push({
      id: "fleet-unreadable",
      severity: "warn",
      path: location,
      message: "fleet.json not found or not valid JSON",
    });
    return null;
  }
  const schemaErrors = validate(fleet, fleetSchema as Schema);
  const errors = schemaErrors.length ? schemaErrors : fleetProblems(fleet);
  if (errors.length)
    findings.push({ id: "fleet-invalid", severity: "error", path: location, message: errors[0] ?? "" });
  else if (manifest.kind !== "platform" && !fleet.products?.some((product) => product.id === manifest.product.id))
    findings.push({
      id: "fleet-unknown-id",
      severity: "error",
      path: location,
      message: `product id "${manifest.product.id}" is not in the fleet; services will reject it`,
    });
  return schemaErrors.length ? null : fleet;
}

/** `kit doctor release`: the release preflight (doctor-release.ts); only machine findings, class `env`. */
function doctorRelease(
  ctx: Ctx,
  root: string,
  manifest: Manifest,
  config: Awaited<ReturnType<typeof loadConfig>>["config"],
  findings: Finding[],
): Result {
  const job = str(ctx.args, "job");
  findings.push(
    ...releaseChecks({
      root,
      config,
      product: process.env.KIT_AUTOPILOT_PRODUCT || config.autopilot?.product || manifest.product.id,
      job,
      offline: ctx.offline,
      env: process.env,
    }),
  );
  const errors = findings.filter((f) => f.severity === "error");
  const warnings = findings.filter((f) => f.severity === "warn").length;
  for (const f of findings.filter((f) => f.severity !== "info"))
    ctx.print(`${f.severity === "error" ? "ERROR" : "warn "} ${f.id}${f.path ? ` ${f.path}` : ""}: ${f.message}`);
  const data = {
    product: manifest.product.id,
    job: job ?? null,
    class: "env",
    findings,
    errors: errors.length,
    warnings,
  };
  if (!errors.length) return ok(data, `doctor release: ready (${warnings} warnings)`);
  return fail(
    `release preflight (env): ${errors.map((f) => `${f.id}: ${f.message}`).join("; ")}`.slice(0, 900),
    EXIT.checks,
    data,
    ["kit doctor release --json"],
  );
}

/** `kit doctor`; `--support`: the same run as a report to paste into a support message (doctor-support.ts), exit 0. */
export async function doctor(ctx: Ctx): Promise<Result> {
  if (ctx.args.flags.support !== true) return runDoctor(ctx);
  return supportReport(findRoot(ctx.args), await runDoctor({ ...ctx, print: () => {} }));
}

/** Everything that makes a repo drift from the kit or costs agents context. */
async function runDoctor(ctx: Ctx): Promise<Result> {
  const root = findRoot(ctx.args);
  const findings: Finding[] = [];
  let manifest: Manifest;
  try {
    manifest = loadManifest(root);
  } catch (error) {
    if (!(error instanceof KitError)) throw error;
    findings.push({ id: "manifest-invalid", severity: "error", path: ".kit/manifest.json", message: error.message });
    return fail(error.message, EXIT.checks, { findings, errors: 1, warnings: 0 }, error.next);
  }
  const { config, error: configError } = await loadConfig(root);
  if (configError)
    findings.push({ id: "config-invalid", severity: "error", path: "kit.config.ts", message: configError });
  if (ctx.args.positionals[0] === "release") return doctorRelease(ctx, root, manifest, config, findings);

  if (config.doctor?.checkBunVersion === true) {
    const packageManager = tryReadJson<{ packageManager?: unknown }>(join(root, "package.json"))?.packageManager;
    const pin =
      typeof packageManager === "string"
        ? /^bun@(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\+[^\s]+)?$/.exec(packageManager)?.[1]
        : undefined;
    if (pin && pin !== Bun.version)
      findings.push({
        id: "bun-version-mismatch",
        severity: "warn",
        path: "package.json",
        message: `packageManager pins Bun ${pin}, but this command is running Bun ${Bun.version}`,
      });
  }

  const license = manifest.kit.license;
  if (license) {
    const checked = await checkLicense(root, license, { offline: ctx.offline });
    if (!licenseOk(checked))
      findings.push({
        id: "license",
        severity: "error",
        path: LICENSE_FILE,
        message: licenseFailure(checked, license),
      });
  }
  const modules = checkCore(root, manifest, findings);
  checkDocs(root, manifest, findings);
  checkLessons(root, findings);
  checkSigningKeys(root, manifest, findings);
  checkPlatforms(root, manifest, findings);
  findLongFiles(root, config.doctor?.maxFileLines ?? 500, config.doctor?.ignore ?? [], findings);
  const files = listFiles(root);
  const fleet = checkFleet(ctx, root, manifest, config.fleet, findings);
  checkWiring(root, manifest, files, findings);
  checkPinLink(root, manifest, findings);
  checkTrackedMap(root, findings);
  checkWatchKeys(root, manifest, files, findings);
  checkEnvironments(root, manifest, files, findings);
  checkIndexes(root, files, findings);
  checkStores(root, manifest, config, files, findings);
  checkEnvSchema(root, manifest, files, findings);
  if (fleet && manifest.kind !== "platform") checkForeignNonprod(root, manifest.product.id, fleet, files, findings);
  checkAutopilot(root, config, findings);
  checkRunnerEnvFiles(root, files, findings);
  checkEnforcement(root, manifest, config, findings);
  await checkForge(root, config, findings, { offline: ctx.offline });
  // Same checks as kit adopt (shared code): the gradual rollout and its health contract, as warnings.
  const gradual =
    manifest.platforms.web || hasWorkerConfig(files)
      ? [...deployWithoutRollout(root, files), ...healthWithoutVersion(root, files)]
      : manifest.platforms.discord
        ? deployWithoutRollout(root, files)
        : [];
  for (const gap of gradual) findings.push({ id: gap.kind, severity: "warn", path: gap.path, message: gap.detail });
  checkAdoptDebt(root, manifest, files, modules, gradual, findings);
  const frozen = frozenSdks(root, manifest);
  for (const f of frozen)
    findings.push({ id: "sdk-frozen", severity: "error", path: f.path, message: frozenSdkMessage([f]) ?? "" });
  // docs/standards/app-security.md and engineering.md findings (warnings; the ratchet below gives them teeth)
  checkSecurity(root, manifest, config, files, findings);
  if (manifest.kind !== "platform") await checkReleaseFlows(root, config.release as never, findings);
  const steps = configError
    ? null
    : await collectSteps(root, manifest, "full").then(
        (plan) => plan.steps,
        () => null,
      );
  checkEngineering(root, manifest, files, steps?.map((step) => step.id) ?? null, findings);
  if (steps && ctx.args.flags["check-package-gates"] === true) {
    const directories = new Set(steps.filter((step) => !step.invalid).map((step) => resolve(root, step.cwd)));
    for (const path of new Set(files)) {
      if (!/(^|\/)package\.json$/.test(path) || /^(kit\/|\.kit\/|\.agents\/)/.test(path)) continue;
      if (directories.has(resolve(root, dirname(path)))) continue;
      const { scripts } = tryReadJson<{ scripts?: Record<string, unknown> }>(join(root, path)) ?? {};
      if (typeof scripts?.test !== "string" && typeof scripts?.typecheck !== "string") continue;
      findings.push({
        id: "package-without-gate",
        severity: "warn",
        path,
        message:
          "has a test or typecheck script but no full-gate step runs in this directory; check for coverage from another directory",
      });
    }
  }

  // Off unless the kit names a latest-release URL and the owner left it on; never a failure, silent when up to date.
  const newer = updateLine(await checkLatestRelease(updateCheckUrl(manifest.kit), manifest.kit.version, ctx.offline));
  if (newer) {
    findings.push({ id: "kit-update-available", severity: "info", message: newer });
    ctx.print(`info  ${newer}`);
  }
  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warn").length;
  const data = {
    kit: manifest.kit.version,
    product: manifest.product.id,
    modules: Object.fromEntries(
      Object.entries(modules).map(([id, m]) => [
        id,
        { version: m.version, pristine: m.pristine, customized: m.customized.length, deleted: m.deleted.length },
      ]),
    ),
    findings,
    errors,
    warnings,
  };
  // engineering.md 9: --score (one JSON line, display only), --baseline (record legacy counts), --ratchet (exit 5 on new)
  if (ctx.args.flags.baseline === true && !ctx.dryRun) writeBaseline(root, findings);
  if (ctx.args.flags.score === true) {
    const line = score(manifest.product.id, manifest.kit.commit ?? "", findings, readBaseline(root));
    return ok({ ...line }, JSON.stringify(line));
  }
  if (ctx.args.flags.ratchet === true) {
    const added = newCounts(findings, readBaseline(root));
    if (Object.keys(added).length)
      return fail(
        `new doctor findings since the baseline: ${Object.entries(added)
          .map(([id, n]) => `${id} +${n}`)
          .join(", ")}`,
        EXIT.checks,
        { new: added },
        ["kit doctor --json"],
      );
    return ok({ new: {} }, "doctor ratchet: no new findings");
  }
  for (const f of findings.filter((f) => f.severity !== "info"))
    ctx.print(`${f.severity === "error" ? "ERROR" : "warn "} ${f.id}${f.path ? ` ${f.path}` : ""}: ${f.message}`);
  const summary = `doctor: ${errors} errors, ${warnings} warnings (kit ${manifest.kit.version}, ${Object.keys(modules).length} modules)`;
  if (errors === 0) return ok(data, summary);
  return fail(
    `${errors} checks failed: ${[...new Set(findings.filter((f) => f.severity === "error").map((f) => f.id))].join(", ")}`,
    EXIT.checks,
    data,
    ["kit doctor --json"],
    summary,
  );
}
