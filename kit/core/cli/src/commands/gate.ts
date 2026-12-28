import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { GateStep } from "../../../config/src/index.ts";
import { touches } from "../../../gates/src/cache.ts";
import {
  cachedSteps,
  changedFiles,
  declaredOnly,
  formatResults,
  type GateName,
  type GateOptions,
  type GateOutcome,
  hasPass,
  hostCaps,
  isOsCap,
  listFiles,
  matchesAny,
  passKey,
  type ResolvedStep,
  recordPass,
  recordPasses,
  runGate,
  skippedRequired,
  stopSteps,
  unproven,
  verdict,
} from "../../../gates/src/index.ts";
import { isSha, isThinRepo, kitPath } from "../../../gates/src/pin.ts";
import { gateSecurity } from "../../../gates/src/security/gate-check.ts";
import { quoteArg, shellArgv } from "../../../gates/src/shell.ts";
import { agentsOverBudget } from "../agents-budget.ts";
import { str } from "../args.ts";
import { loadConfig } from "../config.ts";
import type { Ctx } from "../ctx.ts";
import {
  cleanHead,
  dirtyPaths,
  gateContext,
  recordGateWrites,
  reportGate,
  statusUrl,
  wantsStatus,
} from "../forge/gate-status.ts";
import type { StatusState } from "../forge/index.ts";
import { frozenSdkMessage, frozenSdks } from "../frozen-sdk-lint.ts";
import { tryReadJson } from "../fsx.ts";
import { git } from "../git.ts";
import { installedPacks } from "../install.ts";
import { installedServiceModule, moduleDir } from "../kitsource.ts";
import { lockfileDrift } from "../lockfile.ts";
import { findRoot, loadManifest, type Manifest } from "../manifest.ts";
import { hasPinnedPackages, installPinnedWorkspace, pinnedInstallStale } from "../pinned-bun-install.ts";
import { proofKey, proofParts, treeHash } from "../proof.ts";
import { EXIT, fail, KitError, ok, type Result } from "../result.ts";
import { fixedSecurityTxt, fixedSecurityTxtMessage } from "../security-txt-lint.ts";
import { workspaceDeps, workspacePackages } from "../workspace-deps.ts";
import { commandNeeds } from "./doctor-release.ts";

const GATES: GateName[] = ["fast", "full", "deploy", "extended"];
// Existing client diagnostics; no extra polling and no streaming of the remote command's ordinary output.
const BUILD_RUN_PROGRESS =
  /^build-run: (?:job j[0-9a-f]{16} queued in buildq\b|waiting in buildq: |[\w.-]+ \(via buildq job j[0-9a-f]{16}, waited \d+s\)$)/;
const BUILDQ_PROGRESS = /^buildq: job j[0-9a-f]{16} (?:queued\b|waiting: |on [\w.-]+ \(waited \d+s\)$)/;

/** True when `dir/package.json` declares the script. */
export function hasScript(dir: string, script: string): boolean {
  return Boolean(tryReadJson<{ scripts?: Record<string, string> }>(join(dir, "package.json"))?.scripts?.[script]);
}

/**
 * True when a pack step runs in (or with) a package the pack declares but the product does not have: an unmapped
 * optional package such as `{util}`. Such a step has nothing to check, so it is dropped instead of failing the gate;
 * a key the pack does not declare still fails the step as unknown. A step with `without` belongs to the pack's shape
 * without those packages (a website-only web product deploys from the website): dropped while any of them is mapped.
 */
export function inAbsentPackage(
  step: GateStep & { without?: string[] },
  packages: Record<string, unknown>,
  paths: Record<string, string>,
): boolean {
  const keys = [...`${step.run} ${step.cwd ?? ""}`.matchAll(/\{([A-Za-z0-9_-]+)\}/g)].map(([, key]) => key as string);
  return keys.some((key) => key in packages && !paths[key]) || (step.without ?? []).some((key) => Boolean(paths[key]));
}

const DOCKER_CALL = /(^|[\s;&|(`$"'])(docker|docker-compose|podman)(?=\s|$)/m;

/**
 * True when a step that does not declare `host: "docker"` still calls docker: its command does, or a repo script the
 * command names (one level, e.g. `scripts/with-test-db.sh bun run test`) does. Such a step is placed where docker is
 * (`wants`), never skipped for it: a script may fall back without docker.
 */
export function usesDocker(root: string, step: Pick<ResolvedStep, "run" | "cwd">): boolean {
  if (DOCKER_CALL.test(step.run)) return true;
  for (const word of step.run.split(/[\s;&|()<>]+/)) {
    const path = word.replace(/^["']|["']$/g, "");
    if (!/^[\w@.~/-]+$/.test(path) || !/\/|\.(sh|bash|py|ts|js|mjs)$/.test(path) || path.startsWith("-")) continue;
    for (const file of [join(root, step.cwd || ".", path), join(root, path)]) {
      try {
        const info = statSync(file);
        if (!info.isFile() || info.size > 256_000) continue;
        if (DOCKER_CALL.test(readFileSync(file, "utf8"))) return true;
      } catch {}
    }
  }
  return false;
}

/** Replaces `{key}` with the package path from the manifest. `{changed}` is left for the runner. */
function resolveStep(
  root: string,
  step: GateStep,
  from: GateName,
  paths: Record<string, string>,
  pack?: string,
): ResolvedStep {
  const prefix = pack ? `${pack}:` : "";
  const unknown = new Set<string>();
  const fill = (text: string) =>
    text.replace(/\{([A-Za-z0-9_-]+)\}/g, (whole, key: string) => {
      if (key === "changed") return whole;
      if (!paths[key]) unknown.add(key);
      return paths[key] ?? whole;
    });
  const resolved: ResolvedStep = {
    id: `${prefix}${step.id}`,
    run: fill(step.run),
    cwd: fill(step.cwd ?? ".").replace(/\/+$/, "") || ".",
    from,
  };
  if (pack) resolved.pack = pack;
  // A glob naming a package the product does not have (an unmapped optional pack package such as `{util}`) has no
  // files: drop it instead of failing the step. A step whose own `run`/`cwd` names such a package never gets here
  // (`inAbsentPackage`); any other unmapped key in `run`/`cwd` marks the step invalid.
  const mapped = (glob: string) =>
    [...glob.matchAll(/\{([A-Za-z0-9_-]+)\}/g)].every(([, key]) => key === "changed" || Boolean(paths[key as string]));
  const globs = (list: string[]) =>
    list.filter(mapped).map((glob) => glob.replace(/\{([A-Za-z0-9_-]+)\}/g, (w, k: string) => paths[k] ?? w));
  if (step.inputs?.length) resolved.inputs = globs(step.inputs);
  if (step.outputs?.length) resolved.outputs = globs(step.outputs);
  if (step.host) resolved.host = step.host;
  else if (!unknown.size && usesDocker(root, resolved)) resolved.wants = ["docker"];
  if (step.timeoutSec) resolved.timeoutSec = step.timeoutSec;
  if (step.after?.length) resolved.after = step.after.map((id) => `${prefix}${id}`);
  // `fallback`: the package has no script of the name `run` calls (e.g. no per-package `typecheck`).
  const script = /^bun run ([\w:.-]+)$/.exec(resolved.run)?.[1];
  if (step.fallback && script && !hasScript(join(root, resolved.cwd), script)) resolved.run = fill(step.fallback);
  if (unknown.size)
    resolved.invalid = `unknown package {${[...unknown].join("}, {")}}: not mapped in .kit/manifest.json`;
  return resolved;
}

/**
 * Steps of a gate: every installed pack's, then every installed service module's (`kit/services/<name>/module.json`,
 * `{dir}` = its directory, ids `<module>:<step>`), then the product's own from kit.config.ts. `deploy` includes `full`.
 */
export async function collectSteps(root: string, manifest: Manifest, gate: GateName) {
  const { config, error } = await loadConfig(root);
  if (error) throw new KitError(error);
  const allPaths: Record<string, string> = {};
  for (const platform of Object.values(manifest.platforms)) Object.assign(allPaths, { ...platform.paths, ...allPaths });
  const services = Object.keys(manifest.modules)
    .sort()
    .flatMap((id) => {
      const spec = installedServiceModule(root, manifest, id);
      return spec?.gates ? [{ id, gates: spec.gates, dir: moduleDir(id, manifest) }] : [];
    });
  const own = new Set<ResolvedStep>();
  // Own release commands named in the config (string jobs and kind defaults deploy through the pack: no script).
  const jobs = config.autopilot?.jobs ?? [];
  const deployRuns = jobs.flatMap((j) =>
    typeof j === "object" && typeof j.deploy === "object" && j.deploy && "run" in j.deploy ? [j.deploy.run] : [],
  );
  // Kit's own steps (release plan, csp, events, compat replay) run the Kit that runs this gate: under a pin the
  // installed revision (`kitPath`), never the product's vendored copy, whose CLI may lack what this Kit calls
  const releasePlanStep =
    gate !== "deploy" && manifest.modules.autopilot && manifest.modules.cli && jobs.length
      ? (from: GateName) =>
          resolveStep(
            root,
            {
              id: "kit:release-plan",
              run: `bun ${kitStepPath(root, `${moduleDir("cli", manifest)}/src/main.ts`)} release plan --check`,
              cwd: ".",
              inputs: [
                "kit.config.ts",
                `${moduleDir("autopilot", manifest)}/src/**`,
                ...new Set(deployRuns.flatMap((run) => commandNeeds(run).scripts.filter((f) => !f.startsWith("/")))),
              ],
            },
            from,
            {},
          )
      : null;
  const gather = (sources: GateName[]) => {
    const steps: ResolvedStep[] = [];
    for (const from of sources) {
      for (const pack of installedPacks(root, manifest)) {
        const paths = manifest.platforms[pack.id]?.paths ?? {};
        for (const step of pack.gates[from] ?? [])
          if (!inAbsentPackage(step, pack.packages ?? {}, paths))
            steps.push(resolveStep(root, step, from, paths, pack.id));
      }
      for (const service of services)
        for (const step of service.gates[from] ?? [])
          steps.push(resolveStep(root, step, from, { dir: service.dir }, service.id));
      // Every product with the support chat allows it in its security headers (docs/standards/support.md)
      if (from === "full" && manifest.modules["support-chat"])
        steps.push(
          resolveStep(
            root,
            {
              id: "csp",
              run: `bun ${kitStepPath(root, `${moduleDir("support-chat", manifest)}/src/csp-check.ts`)}`,
              cwd: ".",
            },
            from,
            {},
            "support-chat",
          ),
        );
      // `kit release plan --check` (standard release-contract.md rule 7): a kit or config change that breaks the
      // release plan fails before it is merged. Keyed by the config, the runner and the scripts the release names.
      if ((from === "fast" || from === "full") && releasePlanStep) steps.push(releasePlanStep(from));
      // Event catalogue (tracking.md R39): `kit events check` + `gen --check` once a product has telemetry/events.json.
      if (
        (from === "fast" || from === "full") &&
        manifest.modules.cli &&
        existsSync(join(root, "telemetry", "events.json"))
      ) {
        const cli = `bun ${kitStepPath(root, `${moduleDir("cli", manifest)}/src/main.ts`)} events`;
        steps.push(
          resolveStep(
            root,
            {
              id: "kit:events",
              run: `${cli} check && ${cli} gen --check`,
              cwd: ".",
              inputs: ["**/*.{ts,tsx,js,jsx,mjs,cjs,swift,kt,py,json}"],
            },
            from,
            {},
          ),
        );
      }
      // Compat replay (deploy.md rule 19): recorded requests of every shipped client against the candidate server.
      if (from === "full" && manifest.modules.rollout && existsSync(join(root, "compat", "compat.json"))) {
        const compat = resolveStep(
          root,
          {
            id: "kit:compat-replay",
            run: `bun ${kitStepPath(root, `${moduleDir("rollout", manifest)}/compat-replay.ts`)} compat/compat.json`,
            cwd: ".",
          },
          from,
          {},
        );
        // A `previous` target needs this checkout's git (history or origin) to get the live commit's tree: an
        // offloaded gate copy has none, so the calling machine runs the step.
        if (compatHasPrevious(join(root, "compat", "compat.json"))) compat.dispatch = true;
        // The autopilot's OS sandbox has no network: the servers cannot install or start (wrangler, packages) and the
        // live release cannot be read, so the step fails there on every base. In the box it runs only outside it:
        // skipped as `unaffected` when the change leaves the compat inputs alone, held (`needs host`) when it touches
        // them; the release gate outside the box still runs it in full.
        if (process.env.KIT_GATE_SANDBOX === "1") {
          compat.inputs = compatInputs(join(root, "compat", "compat.json"));
          compat.host = [...[compat.host ?? []].flat(), OUTSIDE_SANDBOX];
          compat.dispatch = false;
        }
        steps.push(compat);
      }
      for (const step of config.gates?.[from] ?? []) {
        const resolved = resolveStep(root, step, from, allPaths);
        // `local`: an offloaded gate runs it on the calling machine (callerSteps), like a product-placed remote job.
        if (step.local) resolved.dispatch = true;
        own.add(resolved);
        steps.push(resolved);
      }
    }
    return steps;
  };
  const steps = gather(gate === "deploy" ? ["full", "deploy"] : [gate]);
  // An entry is a step id, or a prefix ending in `*` (`web:*` drops every step of the web pack). It drops pack
  // steps only: a product that replaces `ios:*` may name its own steps `ios:test` without disabling them too.
  const disable = config.gates?.disable ?? [];
  const disabled = (id: string) => disable.some((d) => (d.endsWith("*") ? id.startsWith(d.slice(0, -1)) : d === id));
  const seen = new Set<string>();
  const unique = steps.filter(
    (step) => (own.has(step) || !disabled(step.id)) && !seen.has(step.id) && seen.add(step.id),
  );
  // `gates.steps.<id>.after` adds ordering to a pack step without redeclaring it: merged, deduped, never replaced.
  // It is ordering only: an id that is a step of another gate (e.g. a full-only codegen step) is dropped where that
  // step does not run; an id that is a step of no gate stays and fails the step (a typo).
  const overrides = config.gates?.steps ?? {};
  const here = new Set(unique.map((step) => step.id));
  const anyGate = Object.keys(overrides).length ? new Set(gather(GATES).map((step) => step.id)) : here;
  for (const step of unique) {
    const override = overrides[step.id];
    const extra = (override?.after ?? []).filter((id) => here.has(id) || !anyGate.has(id));
    if (extra.length) step.after = [...new Set([...(step.after ?? []), ...extra])];
    // `run` replaces a pack step's command with the product's own lane (same id, same gate): never on own steps.
    if (override?.run && !own.has(step)) {
      step.run = override.run;
      step.cwd = override.cwd ?? ".";
      if (override.inputs) step.inputs = override.inputs;
      if (override.timeoutSec) step.timeoutSec = override.timeoutSec;
      delete step.outputs;
      delete step.invalid;
      step.replaced = true;
    } else if (override?.inputs?.length && !own.has(step))
      // Without `run`, `inputs` is add-only like `after`: files the pack's own command also reads (a shared content
      // package), so a product never disables a pack step to redeclare it.
      step.inputs = [...new Set([...(step.inputs ?? []), ...override.inputs])];
    // `outputs` names where the product's framework really writes (a static export in `out/`, not the pack's
    // `build/`): run.ts serves a cache hit only when every output exists, so wrong outputs re-run the step every time.
    if (override?.outputs && !own.has(step)) step.outputs = override.outputs;
    if (override && "host" in override && !own.has(step)) {
      if (override.host === null) {
        if (step.host?.length) step.packHost = step.host;
        delete step.host;
        step.dispatch = true;
      } else if (override.host !== undefined) step.host = override.host;
    }
  }
  // A step keyed by `inputs` also reads the workspace packages its package depends on (`workspace:` dependencies of
  // its directory's package.json, transitively): a change to a shared package (a contract the client imports)
  // re-runs every dependent step instead of passing them as unaffected. Added in front, so the step's own `!`
  // exclusions still apply to them.
  let packages: Map<string, string> | undefined;
  for (const step of unique) {
    if (!step.inputs?.length || step.invalid) continue;
    packages ??= workspacePackages(root);
    if (!packages.size) break;
    const inputs = step.inputs;
    const extra = workspaceDeps(root, step.cwd, packages)
      .map((dir) => `${dir}/**`)
      .filter((glob) => !inputs.includes(glob));
    if (extra.length) step.inputs = [...extra, ...inputs];
  }
  const unknownOverrides = Object.keys(overrides).filter((id) => !steps.some((step) => step.id === id));
  const remoteWaitSec = config.gates?.remoteWaitSec;
  return { steps: unique, jobs: config.gates?.jobs, remote: config.gates?.remote, remoteWaitSec, unknownOverrides };
}

/**
 * Files a gate may pass for without running a step: docs and repo meta only. Kept strict on purpose: a content
 * file a site builds (`.mdx`, JSON, images) is not here; when no step's inputs cover it, the gate fails instead of
 * posting a pass nobody checked.
 */
export const DOCS_ONLY = [
  "**/*.md",
  "docs/**",
  "LICENSE",
  "LICENSE.*",
  "**/.gitignore",
  ".gitattributes",
  ".editorconfig",
  "CODEOWNERS",
  ".github/CODEOWNERS",
];

/** True when every changed file is docs or repo meta (`DOCS_ONLY`); false for no files or an unknown change. */
export function docsOnly(changed: string[] | null): boolean {
  return Boolean(changed?.length) && (changed ?? []).every((f) => matchesAny(f, DOCS_ONLY));
}

/**
 * Steps an `--affected` run selects: those without `inputs` (always run) and those whose inputs, the product globals
 * or the Kit modules they reach (kit-reach.ts) hold a changed file. `changed` null = everything (no usable base).
 */
export function selectedSteps(
  steps: ResolvedStep[],
  changed: string[] | null,
  root = ".",
  files: string[] = [],
): ResolvedStep[] {
  if (!changed) return steps;
  return steps.filter((step) => touches(root, step, files, changed));
}

export type Coverage =
  | { state: "success"; docsOnly: boolean }
  | { state: "failure"; why: "incomplete" | "no-steps"; detail: string };

/**
 * May this gate's pass be posted as `kit/gate-<gate>` success? A pass that checked nothing (no step ran or hit the
 * cache) is one only for a docs-only change; a pass with steps skipped for a capability this machine lacks
 * ("passed, incomplete") never is. Both were posted as success once and merged a native change unchecked.
 */
export function coverage(outcome: GateOutcome, changed: string[] | null, delegated = false): Coverage {
  if (outcome.incomplete) {
    const ids = outcome.results.filter((r) => r.needs?.length).map((r) => r.id);
    return {
      state: "failure",
      why: "incomplete",
      detail: `not run (needs ${outcome.needs.join(", ")}, missing on this machine): ${ids.join(", ")}`,
    };
  }
  const proven = outcome.results.filter((r) => r.status === "ok" || r.status === "cached").length;
  if (proven > 0 || delegated) return { state: "success", docsOnly: false };
  if (docsOnly(changed)) return { state: "success", docsOnly: true };
  return { state: "failure", why: "no-steps", detail: noStepsDetail(changed) };
}

function noStepsDetail(changed: string[] | null): string {
  if (!changed?.length) return "0 steps ran and no change to judge against the default branch; run without --affected";
  const code = changed.filter((f) => !matchesAny(f, DOCS_ONLY));
  return `0 steps ran for a change outside docs (${code.slice(0, 3).join(", ")}${code.length > 3 ? ", ..." : ""})`;
}

/** compat.json declares a previous-server target (`previous`, src/compat.ts of the rollout module). */
/**
 * What a compat replay reads in the repo (the box's affected check): `inputs` of compat.json when given, else
 * `compat/**` plus every repo folder a target's `serve` command changes into (`cd packages/server`).
 */
export function compatInputs(file: string): string[] {
  try {
    const c = JSON.parse(readFileSync(file, "utf8")) as { inputs?: unknown; targets?: { serve?: unknown }[] };
    if (Array.isArray(c.inputs) && c.inputs.every((i) => typeof i === "string") && c.inputs.length)
      return [...new Set(["compat/**", ...(c.inputs as string[])])];
    const dirs = (c.targets ?? []).flatMap((t) =>
      typeof t.serve === "string"
        ? [...t.serve.matchAll(/(?:^|[;&|(]\s*)cd\s+([A-Za-z0-9_.\-/]+)/g)].map((m) => m[1]!.replace(/^\.\/|\/+$/g, ""))
        : [],
    );
    return [
      ...new Set([
        "compat/**",
        ...dirs
          .filter((d) => d && d !== "." && !d.startsWith("/") && !d.split("/").includes(".."))
          .map((d) => `${d}/**`),
      ]),
    ];
  } catch {
    return ["compat/**"];
  }
}

/**
 * The path a Kit step runs: the pinned revision's file (`kitPath`) when the gate runs pinned; else the product's
 * copy; a thin-vendored product has no copy of most Kit files (only entry stubs), so there the product's launcher
 * runs the file of its pinned revision (the autopilot's box has no `KIT_PIN`: before this, steps such as
 * `support-chat:csp` failed there with "Module not found" on every base).
 */
export function kitStepPath(root: string, rel: string, env: Record<string, string | undefined> = process.env): string {
  const mapped = kitPath(rel, env);
  if (mapped !== rel || existsSync(join(root, rel)) || !isThinRepo(root)) return mapped;
  const launcher = "kit/core/config/bin/kit.ts";
  return existsSync(join(root, launcher)) ? `${launcher} ${rel}` : mapped;
}

export function compatHasPrevious(file: string): boolean {
  try {
    const c = JSON.parse(readFileSync(file, "utf8")) as { targets?: { previous?: unknown }[] };
    return (c.targets ?? []).some((t) => t.previous !== undefined);
  } catch {
    return false;
  }
}

/** Gate offload settings: the environment, else the host file `KIT_HOST_ENV` (default /etc/kit/host.env, KEY=VALUE
 * lines), so git hooks and agent shells that never saw a profile get the same host policy. */
export function offloadEnv(env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const file = env.KIT_HOST_ENV ?? "/etc/kit/host.env";
  const host: Record<string, string> = {};
  if (hostFile(file))
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = /^\s*(KIT_GATE_OFFLOAD(?:_CHECK)?)\s*=\s*(.*?)\s*$/.exec(line);
      if (m?.[1] && m[2] !== undefined) host[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
    }
  return { ...host, ...Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) };
}

/**
 * Proof key of a gate on this working tree (every non-ignored file, committed or not), bound to the gate config,
 * lockfile, this machine's toolchain and the Kit version (proof.ts): a pass of another toolchain never stands for it.
 */
export function treeKey(root: string, gate: string, tree = treeHash(root)): string {
  return proofKey(proofParts(root, gate, tree));
}

const FULL_COVERS_FAST = "full+covers-fast";

function missingFastSteps(fast: ResolvedStep[], full: ResolvedStep[]): string[] {
  const check = ({ from: _from, ...step }: ResolvedStep) => step;
  const byId = new Map(full.map((step) => [step.id, check(step)]));
  return fast.filter((step) => !isDeepStrictEqual(check(step), byId.get(step.id))).map((step) => step.id);
}

/**
 * The kit call an offloaded gate job runs. The repo's own CLI by its path in the repo; a pinned CLI (run from the
 * installed revision `KIT_HOME` under `KIT_PIN`) calls the same installed revision on the build machine, and the job
 * fails with 78 when that machine does not have it (never the tree's vendored CLI: no fallback to another Kit).
 * Null: the CLI lives outside the repo and is not a pinned revision (it cannot be called on another machine).
 */
export function offloadKitCall(
  root: string,
  argv: string[],
  gate: string,
  env: Record<string, string | undefined>,
): string | null {
  const args = forwardedArgs(argv.slice(2), gate).map((a) => quoteArg(a));
  const main = relative(root, argv[1] ?? "");
  if (main && !main.startsWith("..")) return ["bun", quoteArg(main), ...args].join(" ");
  const pin = env.KIT_PIN;
  const home = env.KIT_HOME;
  if (!isSha(pin) || !home || relative(home, argv[1] ?? "").startsWith("..")) return null;
  // one simple command (the caller puts `NAME=value` assignments in front of it): bash checks the install, then runs it.
  // No word of it may read as a deploy to run-heavy (`deploy_class`: release/deploy/rollout/publish as a word part),
  // else run-heavy keeps the whole gate on the busy host: the CLI's own pin guard checks the revision marker (78).
  const script = [
    `r="\${KIT_RELEASES_DIR:-/opt/kit/releases}/$0"`,
    `[ -f "$r/host/cli/src/main.ts" ] || { echo "kit gate: Kit $0 is not installed on this build machine: $r is missing" >&2; exit 78; }`,
    `KIT_PIN="$0" KIT_HOME="$r" exec bun "$r/host/cli/src/main.ts" "$@"`,
  ].join("; ");
  return ["bash", "-c", quoteArg(script), pin, ...args].join(" ");
}

/**
 * Host-load offload (host option, off unless set): `KIT_GATE_OFFLOAD_CHECK` = a command that exits 0 when this
 * machine has room for a gate; when it exits non-zero, the whole gate runs through `KIT_GATE_OFFLOAD` instead, a
 * template where `{root}` is the repo root and `{cmd}` the same `kit gate ...` call (plus a frozen install) as one
 * quoted shell argument, e.g. `run-heavy --cap linux --dir {root} -- bash -c {cmd}` (a build queue, with this host as
 * fallback). An offloaded pass is recorded for the exact tree, so the next run of the same gate on the same tree
 * (the pre-push hook after an agent's gate) reuses it instead of running again: nobody needs `--no-verify` on a busy
 * host. Never nested: KIT_GATE_OFFLOADED, RUN_HEAVY or BUILDQ_JOB set = run here.
 * `callerSteps` (see `callerSteps()`) are build-queue clients that only work from this machine: the offloaded job
 * leaves them out (KIT_GATE_CALLER_STEPS) and, once it passed, the caller runs exactly those here.
 * Returns a terminal result (an exit code for a human-mode dispatch), null to run here, or the caller steps still
 * to run here plus the proof key to record when they pass.
 */
export async function offloadGate(
  root: string,
  gate = "full",
  given: Record<string, string | undefined> = process.env,
  callerSteps: string[] = [],
  json = false,
  opts: {
    complete?: boolean;
    noCache?: boolean;
    /** Fast checks with matching definitions in full; only covering all of them may grant a fast proof. */
    fastProofSteps?: string[];
    /** Pass keys of the job's steps on this tree, taken before it is sent: each step the job proves is recorded here. */
    jobKeys?: Map<string, string>;
    /** The caller's steps that wait for no job step: started once the job is sent, so both run at the same time. */
    alongside?: () => Promise<GateOutcome>;
    /** Deploy gate: the declared `outputs` of the job's steps, brought back into this checkout (`deployOffloadTemplate`). */
    backs?: string[];
  } = {},
): Promise<number | Result | null | OffloadedPart> {
  const env = offloadEnv(given);
  const check = env.KIT_GATE_OFFLOAD_CHECK;
  if (!env.KIT_GATE_OFFLOAD || !check || env.KIT_GATE_OFFLOADED || env.RUN_HEAVY || env.BUILDQ_JOB) return null;
  // The deploy gate's outputs (the website build, bundles) are what the release ships from this checkout right after.
  // Offloaded without them coming back, the release shipped whatever older build sat here under the new release id (a
  // stale website bundle went out once). So it is offloaded only through a template that brings the job's declared
  // outputs back (`{back}`), the job builds them from scratch, and a recorded offloaded pass is never reused for it.
  const deploy = gate === "deploy";
  const template = deploy ? deployOffloadTemplate(env) : env.KIT_GATE_OFFLOAD;
  if (!template) return null;
  // build-run --git carries no submodules
  if (deploy && existsSync(join(root, ".gitmodules"))) return null;
  const tree = treeHash(root);
  // `complete`: the verdict will be posted, so the job must fail an incomplete or step-less pass (the child gets
  // KIT_GATE_REQUIRE_COMPLETE) and only a pass recorded under that rule is reused: a plain pass of the same tree (a
  // pre-push on a machine without the native lanes) once became a posted success.
  const proofOf = (g: string, complete: boolean) => treeKey(root, complete ? `${g}+complete` : g, tree);
  const key = proofOf(gate, Boolean(opts.complete));
  const proven = (g: string) => hasPass(root, proofOf(g, true)) || (!opts.complete && hasPass(root, proofOf(g, false)));
  if (!deploy && !opts.noCache && (proven(gate) || (gate === "fast" && proven(FULL_COVERS_FAST)))) {
    const line = `kit gate ${gate}: reusing the offloaded pass of this exact tree`;
    // stdout carries only the result object under --json: the note goes to stderr there (people see `human`).
    if (json) console.error(line);
    return ok({ gate, ok: true, reused: true }, line);
  }
  const room = Bun.spawnSync(shellArgv(check), { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  if (room.exitCode === 0) return null;
  const kitCall = offloadKitCall(root, process.argv, gate, env);
  if (!kitCall) return null; // a kit outside the repo cannot be called on another machine
  const leave = callerSteps.length ? `KIT_GATE_CALLER_STEPS=${quoteArg(callerSteps.join(","))} ` : "";
  const strict = opts.complete ? "KIT_GATE_REQUIRE_COMPLETE=1 " : "";
  const setup = json ? "" : `printf '%s\\n' 'kit gate: installing workspace dependencies' >&2; `;
  const checks = json ? "" : `printf '%s\\n' 'kit gate: starting checks' >&2; `;
  const install = `if [ -f package.json ]; then ${setup}bun install --frozen-lockfile >/dev/null || exit $?; fi; `;
  const prepare = hasPinnedPackages(root) ? "KIT_GATE_PREPARE_PINNED=1 " : `${install}${checks}`;
  const backs = deploy ? (opts.backs ?? []) : [];
  const cmd = `${deploy ? deployJobPrefix(backs, env) : ""}${prepare}KIT_GATE_OFFLOADED=1 ${strict}${leave}${kitCall}`;
  let line = template
    .replaceAll("{root}", quoteArg(root))
    .replaceAll("{back}", backs.map((b) => `--back ${quoteArg(b)}`).join(" "))
    .replaceAll("{cmd}", quoteArg(cmd));
  // The job's output is copied (people stream it, so it is not held back): its counts go into a split gate's
  // verdict (else the status reads "0 ran" for a change the job did check) and its step lines are the passes to keep.
  const copyDir = !json && process.platform !== "win32" ? mkdtempSync(join(tmpdir(), "kit-offload-")) : "";
  const copy = copyDir ? join(copyDir, "out") : "";
  if (copy) {
    line = `{ (${line}); echo $? > ${quoteArg(`${copy}.code`)}; } | tee ${quoteArg(copy)}; exit "$(cat ${quoteArg(`${copy}.code`)} 2>/dev/null || echo 1)"`;
  }
  const captureBackError = json && backs.length > 0;
  const run = Bun.spawn(shellArgv(line), {
    cwd: root,
    stdin: "ignore",
    stdout: json ? "pipe" : "inherit",
    stderr: captureBackError ? "pipe" : "inherit",
    env: { ...process.env, KIT_GATE_OFFLOADED: "1" },
  });
  const early = opts.alongside?.();
  const [stdout, stderrTail, exitCode] = await Promise.all([
    json ? new Response(run.stdout as ReadableStream).text() : "",
    captureBackError ? streamStderrTail(run.stderr as ReadableStream<Uint8Array>) : "",
    run.exited,
  ]);
  const code = exitCode ?? 1;
  const result = json ? offloadedResult(gate, code, stdout, captureBackError ? stderrTail : undefined) : undefined;
  let copied = "";
  if (copy) {
    copied = existsSync(copy) ? readFileSync(copy, "utf8") : "";
    rmSync(copyDir, { recursive: true, force: true });
  }
  // Deploy gate, the build queue is down (255) or no build host can ever run it (76): the whole gate runs here.
  const down = deploy && (code === 255 || code === 76) && result?.status !== "ok";
  if (code !== 0 || result?.status === "error") {
    // the job decided the gate: the caller's steps still running are stopped (a build-queue client cancels its job)
    if (early) {
      stopSteps();
      await early;
    }
    if (down) {
      console.error(
        `kit gate deploy: the build queue ${code === 255 ? "is down or unreachable" : "has no host for this job"} (exit ${code}): running the deploy gate HERE instead`,
      );
      return null;
    }
    return result ?? code;
  }
  const lost = backs.filter((b) => !existsSync(join(root, b)));
  if (lost.length) {
    console.error(`kit gate deploy: the job passed but its outputs did not come back: ${lost.join(", ")}`);
    if (early) {
      stopSteps();
      await early;
    }
    return EXIT.checks;
  }
  if (deploy)
    console.error(`kit gate deploy: built on the build queue, outputs back here: ${backs.join(", ") || "none"}`);
  // Keep the job's step passes here (keys of the tree that was sent): the deploy gate, a re-gate after a rebase and
  // the next offload reuse them instead of running the same steps again.
  const passed = jobPasses(result, copied);
  const passes = passed.flatMap((p) => {
    const k = opts.jobKeys?.get(p.id);
    return k ? [{ ...p, key: k }] : [];
  });
  recordPasses(root, gate as GateName, passes);
  const fastProof = opts.fastProofSteps?.length ? proofOf(FULL_COVERS_FAST, Boolean(opts.complete)) : undefined;
  const fastLeft =
    opts.fastProofSteps?.filter((id) => callerSteps.includes(id) || !passed.some((step) => step.id === id)) ?? [];
  if (callerSteps.length) {
    const counts = countsOf(result?.data.counts) ?? countsInText(copied);
    return {
      callerSteps,
      key,
      ...(fastProof ? { fastProof, fastLeft } : {}),
      ...(counts ? { counts } : {}),
      ...(early ? { early: await early } : {}),
    };
  }
  if (!deploy) recordGateProof(root, key, gate);
  if (fastProof && !fastLeft.length) recordGateProof(root, fastProof, FULL_COVERS_FAST);
  return result ?? code;
}

/**
 * What a deploy job brings back for the declared `outputs` of its steps: for each, its top-most git-ignored ancestor
 * (the whole build folder: a declared output is often one marker file, e.g. `build/worker/worker.js`, while the
 * release ships the folder with its source maps and other entry files), else the output itself. Never a node_modules,
 * `.git` or `.kit` path.
 */
export function backRoots(root: string, outputs: string[]): string[] {
  const clean = [...new Set(outputs.map((o) => o.replace(/^\.\/+/, "").replace(/\/+$/, "")))].filter(
    (o) => o && !o.startsWith("/") && !o.split("/").includes(".."),
  );
  const prefixes = [
    ...new Set(clean.flatMap((o) => o.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/")))),
  ];
  const r = prefixes.length
    ? Bun.spawnSync(["git", "check-ignore", "--stdin", "-z"], {
        cwd: root,
        stdin: new TextEncoder().encode(prefixes.map((p) => `${p}\0`).join("")),
        stdout: "pipe",
        stderr: "ignore",
      })
    : null;
  const ignored = new Set((r?.stdout.toString() ?? "").split("\0").filter(Boolean));
  const roots = clean.map((o) => {
    const parts = o.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join("/");
      if (ignored.has(p)) return p;
    }
    return o;
  });
  const bad = (p: string) => p.split("/").some((part) => part === "node_modules" || part === ".git" || part === ".kit");
  return [...new Set(roots)].filter((p) => !bad(p)).sort();
}

/** Public build settings a deploy job gets from this environment: bundlers bake only these prefixes into a client. */
const PUBLIC_BUILD_ENV = /^(VITE|PUBLIC|NEXT_PUBLIC|EXPO_PUBLIC|REACT_APP)_[A-Za-z0-9_]+$/;

/**
 * What an offloaded deploy job runs before the gate: the outputs it brings back are removed first (a warm build-queue
 * copy keeps ignored paths: an older build there must never pass as this one), the tracked `.env*` files are restored
 * (a build-queue sync leaves every `.env*` out; a tracked one is public build config, e.g. `.env.production`), and the
 * public build settings of this environment (`VITE_*`, ...: a release sets e.g. its release name) are passed on. Never
 * any other variable: a build machine gets no secrets.
 */
export function deployJobPrefix(backs: string[], env: Record<string, string | undefined>): string {
  const clean = backs.length ? `rm -rf -- ${backs.map((b) => quoteArg(b)).join(" ")} && ` : "";
  const restore = `{ git ls-files -z -- '.env*' '*/.env*' | xargs -0r git checkout HEAD -- 2>/dev/null || true; } && `;
  const pass = Object.entries(env)
    .filter(([k, v]) => PUBLIC_BUILD_ENV.test(k) && v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `export ${k}=${quoteArg(v ?? "")}; `)
    .join("");
  return `${clean}${restore}${pass}`;
}

/**
 * The deploy gate's offload template: `KIT_GATE_DEPLOY_OFFLOAD` (`{root}`, `{back}`, `{cmd}`), else one derived from a
 * run-heavy `KIT_GATE_OFFLOAD` (same tools and size) that calls `build-run` straight, since only it brings the
 * outputs back (`--back`, `{back}`). Null (the deploy gate runs here, as before): no such template, or no build-run.
 */
export function deployOffloadTemplate(
  env: Record<string, string | undefined>,
  which: (cmd: string) => string | null = (cmd) => Bun.which(cmd, { PATH: env.PATH ?? process.env.PATH ?? "" }),
): string | null {
  if (env.KIT_GATE_DEPLOY_OFFLOAD)
    return env.KIT_GATE_DEPLOY_OFFLOAD.includes("{back}") ? env.KIT_GATE_DEPLOY_OFFLOAD : null;
  const t = env.KIT_GATE_OFFLOAD ?? "";
  if (!/^\s*run-heavy\s/.test(t) || !which("build-run")) return null;
  const opt = (name: string) =>
    new RegExp(`--${name}[\\s=]+("[^"]*"|'[^']*'|\\S+)`).exec(t)?.[1]?.replace(/^["']|["']$/g, "");
  const num = (name: string, dflt: string) => (/^\d+$/.test(opt(name) ?? "") ? (opt(name) as string) : dflt);
  const tools = opt("tools");
  const caps = tools && /^[\w.,<>=+-]+$/.test(tools) ? `linux,${tools}` : "linux";
  return `build-run --sync {root} --git --cap ${quoteArg(caps)} --cpus ${num("cpus", "4")} --mem ${num("mem", "3")} --timeout 3600 --wait 1800 --label kit-gate-deploy {back} -- bash -c {cmd}`;
}

/** The caller's half of an offloaded gate: its steps, the tree proof to record when they pass, the job's counts. */
export interface OffloadedPart {
  callerSteps: string[];
  key: string;
  fastProof?: string;
  fastLeft?: string[];
  counts?: GateCounts;
  /** Outcome of the caller's steps that ran beside the job (`alongside`). */
  early?: GateOutcome;
}

/** Steps the job passed (ran or hit its cache): from its JSON, else from its human step lines (`formatResults`). */
export function jobPasses(result: Result | undefined, text: string): { id: string; seconds: number }[] {
  const steps = result?.data.steps;
  if (Array.isArray(steps))
    return (steps as { id?: unknown; status?: unknown; seconds?: unknown }[]).flatMap((s) =>
      typeof s.id === "string" && (s.status === "ok" || s.status === "cached")
        ? [{ id: s.id, seconds: typeof s.seconds === "number" ? s.seconds : 0 }]
        : [],
    );
  return [...text.matchAll(/^(?:ok {3}(\S+) {2}([\d.]+)s|hit {2}(\S+) {2}cached)$/gm)].map((m) => ({
    id: (m[1] ?? m[3]) as string,
    seconds: Number(m[2] ?? 0),
  }));
}

/**
 * The `kit gate` call the build-queue job repeats: this process's gate arguments without `--dir` (the job runs at its
 * own copy of the root; a caller path such as `kit forge pr merge`'s `gate full --dir /home/...` does not exist
 * there and the job failed "no .kit/manifest.json"). A process that is not `kit gate` sends a plain `gate <name>`.
 */
export function forwardedArgs(argv: string[], gate: string): string[] {
  if (argv[0] !== "gate") return ["gate", gate];
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--dir") i++;
    else if (!a.startsWith("--dir=")) out.push(a);
  }
  return out;
}

export type GateCounts = { ok: number; cached: number; skipped: number };

function countsOf(v: unknown): GateCounts | undefined {
  const c = v as Partial<GateCounts> | undefined;
  return c && [c.ok, c.cached, c.skipped].every((n) => typeof n === "number") ? (c as GateCounts) : undefined;
}

/** The counts of the last gate summary line in a job's human output (`gate full: passed; 9 ran, 2 cached, 0 skipped`). */
export function countsInText(text: string): GateCounts | undefined {
  const all = [...text.matchAll(/^gate \w+: [^\n]*?; (\d+) ran, (\d+) cached, (\d+) skipped/gm)];
  const m = all.at(-1);
  return m ? { ok: Number(m[1]), cached: Number(m[2]), skipped: Number(m[3]) } : undefined;
}

/** Forward progress unchanged; keep only the tail, where build-run reports transfer errors after the gate exits. */
async function streamStderrTail(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let tail = "";
  await stream.pipeTo(
    new WritableStream<Uint8Array>({
      write(chunk) {
        process.stderr.write(chunk);
        tail = (tail + decoder.decode(chunk, { stream: true })).slice(-8192);
      },
    }),
  );
  return tail + decoder.decode();
}

function offloadedResult(gate: string, code: number, stdout: string, backStderr?: string): Result {
  const expected = code === 0 ? "ok" : "error";
  const lines = stdout.trimEnd().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line?.startsWith("{")) continue;
    try {
      const { status, reason, data, next } = JSON.parse(line) as Partial<Result>;
      if (
        (status !== expected && !(code === 74 && backStderr !== undefined && status === "ok")) ||
        typeof reason !== "string" ||
        !data ||
        typeof data !== "object" ||
        !Array.isArray(next)
      )
        continue;
      lines.splice(i, 1);
      if (lines.some(Boolean)) console.error(lines.join("\n"));
      if (code === 74 && status === "ok" && backStderr !== undefined) {
        // The worker succeeded; the client, not the inner gate, failed while returning its artifacts.
        const detail =
          /^buildq-agent: the job succeeded but sending .*? back failed: (.+)$/m.exec(backStderr)?.[1] ??
          /^build-run: the job succeeded on .*? but copying .*? back failed: (.+) \(exit 74\)$/m.exec(backStderr)?.[1];
        return fail(
          `gate ${gate}: the remote gate passed but returning its outputs failed (exit 74)${detail ? `: ${detail.trim().slice(0, 400)}` : ""}`,
          code,
          { gate },
        );
      }
      return { status, reason, data, next, code };
    } catch {}
  }
  if (stdout.trim()) console.error(stdout.trimEnd());
  return fail(`gate ${gate}: build queue returned no gate JSON (exit ${code})`, code || EXIT.internal, { gate });
}

/**
 * Inside a build-queue job ($BUILDQ_JOB and $BUILDQ_OUT set), the first failed gate leaves its step and exit code as
 * the job's summary (buildq f309: `.buildq-summary.json`, shown by build-run at the end), so a caller reading a failed
 * pre-push or check job sees which gate step failed without reading the logs. The first failure wins (a later hook's
 * gate does not overwrite it); never written for a pass. A gate a test starts in a fixture (BUILDQ_JOB cleared, or
 * the test preload drops BUILDQ_OUT) never writes it: a fixture's expected failure became the summary of a green job
 * ("verify failed" on a passing pre-push).
 */
export function noteJobSummary(
  gate: string,
  step: string | undefined,
  code: number,
  failed: string[],
  env: Record<string, string | undefined> = process.env,
): void {
  const out = env.BUILDQ_OUT;
  if (!out || !env.BUILDQ_JOB || !existsSync(out)) return;
  const file = join(out, ".buildq-summary.json");
  if (existsSync(file)) return;
  const note = `gate ${gate} failed: ${failed.join(", ")}`.slice(0, 200);
  try {
    writeFileSync(file, JSON.stringify({ step: `gate ${gate}: ${step ?? "?"}`.slice(0, 80), exit: code, note }));
  } catch {}
}

function recordGateProof(root: string, key: string, gate: string): void {
  // the parts go with the record: `kit release plan` names the part that differs when a later tree has no proof
  recordPass(root, key, { step: `gate-proof:${gate}`, gate, seconds: 0, proof: proofParts(root, gate) });
}

const capsOf = (step: ResolvedStep): string[] =>
  step.host === undefined ? [] : Array.isArray(step.host) ? step.host : [step.host];

/**
 * Steps that need (`host`) or use (`wants`) a tool capability this machine has, such as docker: the build-queue job
 * is placed by the offload command's own caps and its lane may lack the tool (a Linux VM lane without docker skipped
 * them and the gate came back "passed, incomplete", or a docker-backed test failed there). The calling machine runs
 * them instead. OS capabilities stay with the job (the offload command picks the OS).
 */
export function capableHere(steps: ResolvedStep[], caps: string[]): string[] {
  const has = new Set(caps);
  return steps
    .filter((step) => {
      const tools = [...capsOf(step), ...(step.wants ?? [])].filter((cap) => !isOsCap(cap));
      return tools.length > 0 && [...capsOf(step), ...(step.wants ?? [])].every((cap) => has.has(cap));
    })
    .map((step) => step.id);
}

/**
 * Steps an offloaded gate runs on the calling machine: build-queue clients (a step sent through `gates.remote` here
 * because this machine lacks a capability, or a pack step whose product override dropped `host` to place its own
 * remote job) cannot dispatch from inside a build-queue job (no nested client); steps needing a tool this machine has
 * (`capableHere`). Steps ordered after one of them follow it. Ids in gate order.
 */
export function callerSteps(steps: ResolvedStep[], caps: string[], remote: boolean, tools = true): string[] {
  const has = new Set(caps);
  const capable = new Set(tools ? capableHere(steps, caps) : []);
  const ids = new Set(
    steps
      .filter((step) => {
        const needs = capsOf(step);
        // A capability only a declaring machine has (`buildq`: a build-queue client) is not in the job: the caller
        // that declares it runs the step, else the job skipped it and the gate passed "incomplete".
        const mine = needs.length > 0 && needs.some(declaredOnly) && needs.every((cap) => has.has(cap));
        return step.dispatch === true || mine || capable.has(step.id) || (remote && needs.some((cap) => !has.has(cap)));
      })
      .map((step) => step.id),
  );
  for (let grew = true; grew; ) {
    grew = false;
    for (const step of steps)
      if (!ids.has(step.id) && (step.after ?? []).some((id) => ids.has(id))) {
        ids.add(step.id);
        grew = true;
      }
  }
  return steps.filter((step) => ids.has(step.id)).map((step) => step.id);
}

/**
 * Deploy-gate steps that stay on this machine when the gate is offloaded: the deploy gate's own steps that declare no
 * `outputs` (release plans, upload dry-runs, migration plans, bundle checks: they may read this host's credentials
 * and state) and every step ordered after one of them. Builds (`outputs`, brought back) and the full gate's steps go
 * to the job.
 */
export function deployHere(steps: ResolvedStep[]): string[] {
  const ids = new Set(steps.filter((step) => step.from === "deploy" && !step.outputs?.length).map((step) => step.id));
  for (let grew = true; grew; ) {
    grew = false;
    for (const step of steps)
      if (!ids.has(step.id) && (step.after ?? []).some((id) => ids.has(id))) {
        ids.add(step.id);
        grew = true;
      }
  }
  return steps.filter((step) => ids.has(step.id)).map((step) => step.id);
}

/**
 * Steps a gate left un-offloaded inside a build-queue job cannot run (a caller wrapped the whole gate in its own job,
 * e.g. `run-heavy -- bun run gate:full`): the calling machine's steps (`callerSteps`). They are left out with a note;
 * the pre-push hook or a plain `kit gate` on the calling machine runs them (no pass is recorded for them here).
 */
export function notInThisJob(
  steps: ResolvedStep[],
  caps: string[],
  remote: boolean,
  env: Record<string, string | undefined> = process.env,
): string[] {
  // a tool step stays: this job's machine has the tool (`capableHere` is about the caller's, not a job's)
  return env.BUILDQ_JOB && !env.KIT_GATE_OFFLOADED ? callerSteps(steps, caps, remote, false) : [];
}

/**
 * Build steps the calling machine re-runs for the tool steps it took over (`capableHere`): their `after` steps that
 * declare `outputs`, transitively, since those outputs stay on the build machine. The job still runs them too (its own
 * steps may read them); cached where this machine already has the pass. Ids in gate order, not in `leave`.
 */
export function callerDeps(steps: ResolvedStep[], caps: string[], leave: string[]): string[] {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const left = new Set(leave);
  const want = new Set<string>();
  const visit = (id: string) => {
    for (const dep of byId.get(id)?.after ?? []) {
      const step = byId.get(dep);
      if (!step || left.has(dep) || want.has(dep) || !step.outputs?.length) continue;
      want.add(dep);
      visit(dep);
    }
  };
  for (const id of capableHere(steps, caps)) if (left.has(id)) visit(id);
  return steps.filter((step) => want.has(step.id)).map((step) => step.id);
}

/**
 * `--platform` (the packs a release ships): the `deploy`-gate steps of the product's other platform packs (their
 * archive, signing and release checks) are left out, so a web release on a host that declares `signing` does not run
 * and fail the mac release check. `full` steps of every pack, service-module steps and the product's own steps stay.
 */
export function releaseScope(
  steps: ResolvedStep[],
  platforms: string[],
  productPlatforms: string[],
): { steps: ResolvedStep[]; left: string[] } {
  if (!platforms.length) return { steps, left: [] };
  const other = new Set(productPlatforms.filter((id) => !platforms.includes(id)));
  const left = steps
    .filter((step) => step.from === "deploy" && step.pack !== undefined && other.has(step.pack))
    .map((step) => step.id);
  if (!left.length) return { steps, left };
  const out = new Set(left);
  return {
    steps: onlySteps(
      steps,
      steps.filter((step) => !out.has(step.id)).map((step) => step.id),
    ),
    left,
  };
}

/** `steps` narrowed to `ids`; ordering on steps outside them is dropped (those ran and passed elsewhere). */
export function onlySteps(steps: ResolvedStep[], ids: string[]): ResolvedStep[] {
  const keep = new Set(ids);
  return steps
    .filter((step) => keep.has(step.id))
    .map((step) => (step.after ? { ...step, after: step.after.filter((id) => keep.has(id)) } : step));
}

/**
 * Steps of `steps` (not in `caller`) this machine already passed on this tree: the caller runs them as cache hits and
 * the job leaves them out (a re-gate after a rebase, or a deploy after an offloaded full gate, runs only what changed).
 * A build whose `outputs` a job step reads stays in the job: those outputs would not be on the build machine.
 */
export function provenHere(
  steps: ResolvedStep[],
  caller: string[],
  keyOptions: Parameters<typeof cachedSteps>[0],
): string[] {
  const left = new Set(caller);
  const byId = new Map(steps.map((step) => [step.id, step]));
  const proven = new Set(
    cachedSteps(
      keyOptions,
      steps.filter((step) => !left.has(step.id)),
    ),
  );
  for (let grew = true; grew; ) {
    grew = false;
    for (const step of steps)
      if (!left.has(step.id) && !proven.has(step.id))
        for (const dep of step.after ?? [])
          if (proven.has(dep) && byId.get(dep)?.outputs?.length) {
            proven.delete(dep);
            grew = true;
          }
  }
  return steps.filter((step) => proven.has(step.id)).map((step) => step.id);
}

/** Steps of `here` ordered after no job step (directly or through other steps): they start beside the job. */
export function besideJob(steps: ResolvedStep[], here: Set<string>): string[] {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const free = new Map<string, boolean>();
  const isFree = (id: string, seen: Set<string>): boolean => {
    const known = free.get(id);
    if (known !== undefined) return known;
    if (!here.has(id) || seen.has(id)) return false;
    seen.add(id);
    const result = (byId.get(id)?.after ?? []).every((dep) => isFree(dep, seen));
    free.set(id, result);
    return result;
  };
  return steps.filter((step) => isFree(step.id, new Set())).map((step) => step.id);
}

/** One outcome of the parts of a gate run separately, results in declared order. */
export function mergeOutcomes(steps: ResolvedStep[], parts: GateOutcome[]): GateOutcome {
  const byId = new Map(parts.flatMap((part) => part.results.map((r) => [r.id, r] as const)));
  const results = steps.flatMap((step) => byId.get(step.id) ?? []);
  const needs = [...new Set(results.flatMap((r) => r.needs ?? []))].sort();
  return { ok: results.every((r) => r.status !== "failed"), results, incomplete: needs.length > 0, needs };
}

/** The capability of steps that run only outside the autopilot's OS sandbox: no machine declares it. */
export const OUTSIDE_SANDBOX = "outside-sandbox";

/**
 * In the autopilot's OS sandbox (`KIT_GATE_HOST_STEPS`, set by the runner from the base's `security.hostSteps`): those
 * steps need a capability the box never has, so an affected one is skipped as `needs host` (the PR is held) and an
 * unaffected one as `unaffected`. Never set elsewhere.
 *
 * In the box (`KIT_GATE_SANDBOX=1`) the same goes for a pack step that needs a machine capability and whose product
 * places its job itself (`host: null`): its build-queue client has no network there, so running it says nothing about
 * the change (it failed on the base too and ended every run as a red base).
 */
export function outsideSandbox(steps: ResolvedStep[], env: Record<string, string | undefined> = process.env) {
  const ids = new Set((env.KIT_GATE_HOST_STEPS ?? "").split(",").filter(Boolean));
  const boxed = env.KIT_GATE_SANDBOX === "1";
  if (!ids.size && !(boxed && steps.some((step) => step.packHost))) return steps;
  return steps.map((step) =>
    ids.has(step.id) || (boxed && step.packHost)
      ? { ...step, host: [...[step.host ?? []].flat(), OUTSIDE_SANDBOX], dispatch: false }
      : step,
  );
}

/** `kit gate fast|full|deploy|extended`. */
export async function gate(ctx: Ctx): Promise<Result> {
  const name = ctx.args.positionals[0] as GateName;
  if (!GATES.includes(name)) throw new KitError("usage: kit gate fast|full|deploy|extended");
  const root = findRoot(ctx.args);
  if (
    process.env.KIT_GATE_OFFLOADED === "1" &&
    process.env.KIT_GATE_PREPARE_PINNED === "1" &&
    !ctx.dryRun &&
    ctx.args.flags.plan !== true
  ) {
    delete process.env.KIT_GATE_PREPARE_PINNED;
    const code = await installPinnedWorkspace(root, ctx.json);
    if (code !== 0) return fail("kit gate: frozen workspace install failed", code, { step: "workspace-install" });
  } else if (
    process.env.KIT_GATE_OFFLOADED !== "1" &&
    process.env.KIT_GATE_SANDBOX !== "1" &&
    !ctx.dryRun &&
    ctx.args.flags.plan !== true
  ) {
    // steps that run here (all of them, or an offloaded gate's caller steps) use this machine's install
    const stale = pinnedInstallStale(root);
    if (stale) {
      console.error(`kit gate: this checkout's install does not match its pin (${stale}): installing`);
      const code = await installPinnedWorkspace(root, true);
      if (code !== 0) return fail("kit gate: frozen workspace install failed", code, { step: "workspace-install" });
    }
  }
  const manifest = loadManifest(root);
  const collected = await collectSteps(root, manifest, name);
  const { jobs, remoteWaitSec, unknownOverrides } = collected;
  // in the autopilot's OS sandbox a step this box cannot run is reported (the run is held), never wrapped: no network
  const remote = process.env.KIT_GATE_SANDBOX === "1" ? undefined : collected.remote;
  let steps = outsideSandbox(collected.steps);
  // --platform a,b: the packs being released. It narrows --strict, and the release steps (gate `deploy`) of the other
  // packs are left out; every `full` step still runs.
  const platforms = (str(ctx.args, "platform") ?? "").split(",").filter(Boolean);
  const unknown = platforms.filter((id) => !manifest.platforms[id]);
  if (unknown.length) throw new KitError(`--platform ${unknown.join(", ")}: not a platform of this product`);
  const scoped = releaseScope(steps, platforms, Object.keys(manifest.platforms));
  if (scoped.left.length) {
    steps = scoped.steps;
    console.error(
      `kit gate ${name}: --platform ${platforms.join(",")}: release steps of packs not released left out: ${scoped.left.join(", ")}`,
    );
  }
  // Declared (KIT_HOST_CAPS) or detected: only what the steps ask for is probed.
  const host = hostCaps(steps.flatMap((step) => [step.host ?? [], step.wants ?? []].flat()));
  if (ctx.args.flags.plan === true || ctx.dryRun) {
    // `proven`: a keyed step (inputs) already passed on exactly this tree (the same pass records and content keys as
    // a run): the public way for product scripts to skip work the gate proved (never import the gate internals)
    const proven = new Set(
      cachedSteps({ root, gate: name, files: listFiles(root), changed: null, hosts: host.caps }, steps),
    );
    const planned = steps.map((st) => ({ ...st, proven: proven.has(st.id) }));
    return ok(
      { gate: name, host, steps: planned, ...(unknownOverrides.length ? { unknownOverrides } : {}) },
      `gate ${name}: ${steps.map((s) => s.id).join(", ") || "no steps"}`,
    );
  }

  let fastProofSteps: string[] | undefined;
  if (name === "full" && !process.env.KIT_GATE_OFFLOADED) {
    const fast = outsideSandbox((await collectSteps(root, manifest, "fast")).steps);
    const missing = missingFastSteps(fast, steps);
    if (missing.length)
      console.error(`kit gate full does not cover fast: ${missing.join(", ")}; run kit gate fast separately`);
    // The expanded command can depend on --base/--all, and remote build outputs do not come back for these gates.
    else if (!fast.some((step) => step.run.includes("{changed}") || step.outputs?.length))
      fastProofSteps = fast.map((step) => step.id);
  }

  // Every gate (pre-commit, pre-push, fleet sync) refuses an AGENTS.md over its budget: products landed prose that
  // pushed it past 4096 B and only the next kit sync noticed (4502 B and 4376 B).
  const agents = agentsOverBudget(root);
  if (agents) throw new KitError(`gate ${name}: ${agents}`, EXIT.checks, { step: "agents-budget" });
  // Every gate refuses a security.txt with a fixed Expires (a static file or a hard-coded date): it aged out or ran past
  // RFC 9116's one year on several products while every test stayed green (app-security.md row 47).
  const sectxt = fixedSecurityTxtMessage(fixedSecurityTxt(root));
  if (sectxt) throw new KitError(`gate ${name}: ${sectxt}`, EXIT.checks, { step: "security-txt" });
  // Every gate refuses a Kit SDK taken from a tarball in the repo: a website ran one for weeks while each sync brought
  // SDK fixes that never reached its visitors (gates.md).
  const frozen = frozenSdkMessage(frozenSdks(root, manifest));
  if (frozen) throw new KitError(`gate ${name}: ${frozen}`, EXIT.checks, { step: "frozen-sdk" });
  // Every gate but the pre-commit one refuses a bun.lock that no longer matches package.json: a frozen install (the
  // runner's warm step, a build-queue job, a deploy) fails on it, and a gate that installed without --frozen passed it.
  if (name !== "fast" && !process.env.KIT_GATE_OFFLOADED) {
    const drift = lockfileDrift(root);
    if (drift) throw new KitError(`gate ${name}: ${drift}`, EXIT.checks, { step: "lockfile" });
  }
  // `full` refuses a secret or a fixable high/critical vulnerability that this change adds (never an old finding).
  if (name === "full" && !process.env.KIT_GATE_OFFLOADED) {
    const sec = gateSecurity(root, str(ctx.args, "base"));
    for (const line of sec.lines) console.error(line);
    if (sec.failure) throw new KitError(`gate ${name}: ${sec.failure}`, EXIT.checks, { step: "security" });
  }

  // Commit status `kit/gate-<name>` (full by default): only for a clean committed tree, taken before any step runs.
  const statusOn = wantsStatus(name, ctx.args.flags);
  // A caller wrapped the whole gate in its own build-queue job (`run-heavy -- bun run gate:full`): nobody posts the
  // verdict from there (no forge login, no caller waiting for it). Say so: the merge of that head is refused later.
  if (
    !statusOn &&
    !process.env.KIT_GATE_OFFLOADED &&
    wantsStatus(name, ctx.args.flags, { ...process.env, BUILDQ_JOB: "" })
  )
    console.error(
      `kit gate ${name}: inside a build-queue job: no ${gateContext(name)} status from here; run \`kit gate ${name}\` ` +
        "on the calling machine without an outer job (it offloads itself and posts the status)",
    );
  const statusSha = statusOn ? cleanHead(root) : null;
  const dirtyBefore = dirtyPaths(root) ?? [];
  if (statusOn && !statusSha)
    console.error(
      `kit gate ${name}: uncommitted changes or no commit: no ${gateContext(name)} status for this run` +
        (dirtyBefore.length
          ? ` (changed: ${dirtyBefore.slice(0, 5).join(", ")}${dirtyBefore.length > 5 ? ", ..." : ""})`
          : ""),
    );
  const gateStarted = performance.now();
  // Files the steps rewrite (generated types, ...) are remembered for this head, so the next run of the same head is
  // still clean for the status (`cleanHead`); a changed generated file is named once: it belongs in a commit.
  let writesNoted = false;
  const noteWrites = () => {
    if (writesNoted) return;
    writesNoted = true;
    const head = git(["rev-parse", "HEAD"], root);
    if (!head.ok) return;
    const changed = recordGateWrites(root, head.out, dirtyBefore);
    if (changed.length)
      console.error(
        `kit gate ${name}: files changed during the run: ${changed.slice(0, 5).join(", ")}${changed.length > 5 ? ", ..." : ""} ` +
          "(review the diff for edits or generated output)",
      );
  };
  const publish = async (state: StatusState, description: string) => {
    noteWrites();
    if (!statusSha) return undefined;
    const targetUrl = statusUrl();
    const out = await reportGate(root, {
      sha: statusSha,
      gate: name,
      state,
      description,
      ...(targetUrl ? { targetUrl } : {}),
    });
    return { sha: statusSha, context: gateContext(name), state, ...out };
  };
  const took = () => `${Math.round((performance.now() - gateStarted) / 100) / 10}s`;

  // Inside an offloaded job: the caller runs its build-queue clients itself once this part passed.
  const leftToCaller = (process.env.KIT_GATE_OFFLOADED && process.env.KIT_GATE_CALLER_STEPS?.split(",")) || [];
  if (leftToCaller.length) {
    const ids = new Set(leftToCaller);
    // ordering on a step the caller already proved (a cache hit there) is dropped; its own steps' followers are its too
    steps = onlySteps(
      steps,
      steps.filter((step) => !ids.has(step.id)).map((step) => step.id),
    );
    console.error(`kit gate ${name}: left to the calling machine: ${leftToCaller.join(", ")}`);
  }
  const foreign = notInThisJob(steps, host.caps, Boolean(remote));
  if (foreign.length) {
    const ids = new Set(foreign);
    steps = steps.filter((step) => !ids.has(step.id));
    console.error(
      `kit gate ${name}: inside a build-queue job, left to the calling machine: ${foreign.join(", ")} ` +
        `(run \`kit gate ${name}\` there without an outer job: it offloads the rest itself)`,
    );
  }
  // A posted verdict (or the build-queue job of one) must cover the change: no "passed" with no step run for a code
  // change, no "passed, incomplete" (see `coverage`).
  const requireComplete = Boolean(statusSha) || process.env.KIT_GATE_REQUIRE_COMPLETE === "1";
  const affectedOnly = (name === "fast" || ctx.args.flags.affected === true) && ctx.args.flags.all !== true;
  const base = str(ctx.args, "base");
  const changed = affectedOnly ? changedFiles(root, base) : null;
  const noSelectedSteps = selectedSteps(steps, changed, root, changed ? listFiles(root) : []).length === 0;
  // Decided before anything runs or offloads: an --affected run whose change no step's inputs cover.
  if (requireComplete && !leftToCaller.length && noSelectedSteps) {
    const files = changed ?? changedFiles(root, base);
    const data = {
      gate: name,
      ok: docsOnly(files),
      docsOnly: docsOnly(files),
      counts: { ok: 0, cached: 0, skipped: steps.length, failed: 0 },
      steps: [],
    };
    if (docsOnly(files)) {
      const status = await publish(
        "success",
        `gate ${name} passed, docs-only: 0 steps for ${files?.length} docs file(s)`,
      );
      return ok({ ...data, ...(status ? { status } : {}) }, `gate ${name}: docs-only change, no step to run`);
    }
    const detail = noStepsDetail(files);
    const status = await publish("failure", `gate ${name} checked nothing: ${detail}`);
    return fail(`gate ${name} checked nothing: ${detail}`, EXIT.checks, { ...data, ...(status ? { status } : {}) }, [
      `kit gate ${name} --all`,
    ]);
  }
  // Keep the normal local verdict for unaffected steps without syncing or queuing the tree.
  const files = listFiles(root);
  const useCache = ctx.args.flags["no-cache"] !== true;
  const keyOptions = { root, gate: name, files, changed, hosts: host.caps };
  const gateOptions = (only: ResolvedStep[]): GateOptions => ({
    root,
    gate: name,
    steps: only,
    files,
    changed,
    useCache,
    jobs: Number(str(ctx.args, "jobs") ?? jobs ?? Math.min(4, cpus().length)),
    hosts: host.caps,
    ...(remote ? { remote } : {}),
    ...(remoteWaitSec !== undefined ? { remoteWaitSec } : {}),
    ...(ctx.json
      ? {}
      : {
          onStepStart(step) {
            console.error(`kit gate ${name}: starting ${step.id.replace(/[\p{Cc}\p{Cf}]/gu, " ")}`);
          },
          onRemoteLine(step, line) {
            if (BUILD_RUN_PROGRESS.test(line) || BUILDQ_PROGRESS.test(line))
              ctx.print(`  ${step.id}: ${line.replace(/[\p{Cc}\p{Cf}]/gu, " ")}`);
          },
        }),
  });
  // An offloaded gate: the job runs what this machine has not proven yet; the caller's own steps (build-queue
  // clients, cache hits, builds re-run for their outputs) that wait for no job step run beside it, the rest after it.
  const caller = [
    ...new Set([...callerSteps(steps, host.caps, Boolean(remote)), ...(name === "deploy" ? deployHere(steps) : [])]),
  ];
  const proven = useCache ? provenHere(steps, caller, keyOptions) : [];
  const leave = steps.filter((step) => caller.includes(step.id) || proven.includes(step.id)).map((step) => step.id);
  const jobSteps = steps.filter((step) => !leave.includes(step.id));
  const ours = new Set([...leave, ...callerDeps(steps, host.caps, caller)]);
  const beside = besideJob(steps, ours);
  const started = performance.now();
  const offloaded =
    (changed !== null && noSelectedSteps) || jobSteps.length === 0
      ? null
      : await offloadGate(root, name, process.env, leave, ctx.json, {
          complete: requireComplete,
          noCache: !useCache,
          fastProofSteps,
          jobKeys: new Map(
            jobSteps.flatMap((step) => {
              const key = passKey(keyOptions, step);
              return key ? [[step.id, key] as const] : [];
            }),
          ),
          ...(beside.length ? { alongside: () => runGate(gateOptions(onlySteps(steps, beside))) } : {}),
          ...(name === "deploy"
            ? {
                backs: backRoots(
                  root,
                  jobSteps.flatMap((step) => step.outputs ?? []),
                ),
              }
            : {}),
        });
  if (offloaded !== null && (typeof offloaded === "number" || "code" in offloaded)) {
    const code = typeof offloaded === "number" ? offloaded : offloaded.code;
    const child = typeof offloaded === "number" ? undefined : offloaded;
    const c = child?.data.counts as { ok: number; cached: number; skipped: number } | undefined;
    const counted = c ? `; ${c.ok} ran, ${c.cached} cached, ${c.skipped} skipped` : "";
    const status = await publish(
      code === 0 ? "success" : "failure",
      code === 0
        ? `gate ${name} passed${child?.data.docsOnly ? ", docs-only" : ""} (build queue, or its recorded complete pass of this tree)${counted}, ${took()}`
        : `gate ${name} failed on the build queue (exit ${code})${child?.reason ? `: ${child.reason}` : ""}, ${took()}`,
    );
    if (typeof offloaded === "number") process.exit(code);
    return status ? { ...offloaded, data: { ...offloaded.data, status } } : offloaded;
  }
  let proof: string | undefined;
  let queued: GateCounts | undefined;
  let outcome: GateOutcome;
  if (offloaded) {
    const early = offloaded.early;
    const after = [...ours].filter((id) => !early || !beside.includes(id));
    console.error(
      `kit gate ${name}: offloaded part passed` +
        (early ? `; ran here beside it: ${beside.join(", ")}` : "") +
        (after.length ? `; running here: ${after.join(", ")}` : ""),
    );
    steps = onlySteps(steps, [...ours]);
    proof = offloaded.key;
    queued = offloaded.counts;
    outcome =
      early && (!early.ok || !after.length)
        ? early
        : mergeOutcomes(steps, [...(early ? [early] : []), await runGate(gateOptions(onlySteps(steps, after)))]);
  } else outcome = await runGate(gateOptions(steps));
  const seconds = Math.round((performance.now() - started) / 100) / 10;
  for (const line of formatResults(outcome.results)) ctx.print(line);
  // engineering.md 4.2: one wall-time line per run (budgets are measured from the runner ledger, this is the hint)
  const slowest = outcome.results.reduce<(typeof outcome.results)[number] | undefined>(
    (top, r) => (r.status !== "cached" && r.seconds > (top?.seconds ?? -1) ? r : top),
    undefined,
  );
  const wall = { seconds, slowest: slowest ? { id: slowest.id, seconds: slowest.seconds } : null };
  ctx.print(`wall ${seconds}s, slowest ${slowest ? `${slowest.id} ${slowest.seconds}s` : "none"}`);

  const count = (status: string) => outcome.results.filter((r) => r.status === status).length;
  const counts = { ok: count("ok"), cached: count("cached"), skipped: count("skipped"), failed: count("failed") };
  // Steps this machine cannot run: the capability each one needs, so the caller knows what was not checked here.
  const needsHost = outcome.results
    .filter((r) => r.reason?.startsWith("needs host"))
    .map((r) => `${r.id} (${r.reason})`);
  const { incomplete, needs } = outcome;
  const data = {
    gate: name,
    ok: outcome.ok,
    incomplete,
    needs,
    seconds,
    wall,
    counts,
    host,
    needsHost,
    steps: outcome.results,
  };
  // a step that calls a tool it does not declare (`wants`) and failed where that tool is missing: say which
  const lacks = (id: string) => {
    const miss = (steps.find((s) => s.id === id)?.wants ?? []).filter((cap) => !host.caps.includes(cap));
    return miss.length ? `${id} (uses ${miss.join(", ")}, missing on this machine)` : id;
  };
  const failed = outcome.results.filter((r) => r.status === "failed").map((r) => lacks(r.id));
  if (!outcome.ok) {
    noteJobSummary(name, outcome.results.find((r) => r.status === "failed")?.id, EXIT.checks, failed);
    const status = await publish("failure", `gate ${name} failed: ${failed.join(", ")}; ${took()}`);
    return fail(`gate ${name} failed: ${failed.join(", ")}`, EXIT.checks, { ...data, ...(status ? { status } : {}) }, [
      `kit gate ${name} --json`,
    ]);
  }
  // A run placed for a capability (a build-queue job sent with `--cap chrome`) that skipped a step needing it: the
  // step the caller asked for never ran here. A failed check, not "passed, incomplete" with exit 0.
  const required = skippedRequired(outcome.results);
  if (required.length) {
    const list = required.map((r) => `${r.id} (${r.reason})`).join(", ");
    const head = `gate ${name} failed: required step not run on this machine (placed for ${[
      ...new Set(required.flatMap((r) => r.needs ?? [])),
    ].join(", ")}): ${list}`;
    noteJobSummary(
      name,
      required[0]?.id,
      EXIT.checks,
      required.map((r) => r.id),
    );
    const status = await publish("failure", `${head}; ${took()}`);
    return fail(head, EXIT.checks, { ...data, required: required.map((r) => r.id), ...(status ? { status } : {}) }, [
      `kit gate ${name} --json`,
    ]);
  }
  // A split gate: the build-queue job's counts first, then this machine's (its steps are often unaffected native
  // lanes, and a bare "0 ran" read like a pass that checked nothing).
  const here = `${counts.ok} ran, ${counts.cached} cached, ${counts.skipped} skipped`;
  const summary = queued
    ? `gate ${name}: ${verdict(outcome)}; build queue: ${queued.ok} ran, ${queued.cached} cached, ${queued.skipped} skipped; here: ${here}, ${seconds}s`
    : `gate ${name}: ${verdict(outcome)}; ${here}, ${seconds}s`;
  // The steps passed; may that be posted (or reported to the caller that posts it) as the gate's pass?
  const judged = requireComplete
    ? coverage(
        outcome,
        counts.ok + counts.cached ? changed : (changed ?? changedFiles(root, base)),
        // the job's part counts only when it proved a step (or its counts are unknown): two halves that each left the
        // work to the other are no pass
        (Boolean(proof) && (!queued || queued.ok + queued.cached > 0)) || leftToCaller.length > 0,
      )
    : undefined;
  if (judged?.state === "failure") {
    const head = judged.why === "incomplete" ? `gate ${name} incomplete` : `gate ${name} checked nothing`;
    const status = await publish("failure", `${head}: ${judged.detail}`);
    return fail(`${head}: ${judged.detail}`, EXIT.checks, { ...data, ...(status ? { status } : {}) }, [], summary);
  }
  const docs = judged?.state === "success" && judged.docsOnly;
  // The offloaded part passed and the caller's own steps too: the whole tree is proven (pre-push reuses it).
  if (proof) recordGateProof(root, proof, name);
  // --strict (releases): steps this machine could not run are a failed check, not a pass. With --platform only the
  // released packs' steps and the product's own count; the other packs' skipped steps stay reported as incomplete.
  const blocking = ctx.args.flags.strict === true ? unproven(steps, outcome.results, platforms) : [];
  if (blocking.length) {
    const list = blocking.map((r) => `${r.id} (${r.reason})`).join(", ");
    const status = await publish("failure", `gate ${name} incomplete: not run: ${list}`);
    return fail(
      `gate ${name} incomplete: not run here: ${list}`,
      EXIT.checks,
      { ...data, ...(status ? { status } : {}) },
      [],
      summary,
    );
  }
  if (
    offloaded?.fastProof &&
    offloaded.fastLeft?.every((id) =>
      outcome.results.some((step) => step.id === id && (step.status === "ok" || step.status === "cached")),
    )
  )
    recordGateProof(root, offloaded.fastProof, FULL_COVERS_FAST);
  const said = summary
    .replace(/^gate \w+: /, `gate ${name} `)
    .replace(/^(gate \w+ passed)/, docs ? "$1, docs-only" : "$1");
  const status = await publish("success", `${said} (total ${took()})`);
  return ok(
    { ...data, ...(docs ? { docsOnly: true } : {}), ...(status ? { status } : {}) },
    incomplete ? `${summary}; not run on this machine: ${needsHost.join(", ")}` : summary,
  );
}

/** The host settings file is read only when it is a regular file: a directory or an unreadable path (a test's
 * "/nonexistent" that a stray `HOME=/nonexistent` run created) means "no host settings", never a throw. */
function hostFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
