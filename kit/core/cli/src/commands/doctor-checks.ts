import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { KitConfig } from "../../../config/src/index.ts";
import { gitEnv } from "../../../gates/src/git-env.ts";
import { HOOK_MARKER, hooksDir } from "../../scripts/hooks-install.ts";
import { companyBlock } from "../company.ts";
import { PIN_ROOT, pinLinkProblem } from "../from-pin.ts";
import { readText, tryReadJson } from "../fsx.ts";
import { installedPacks } from "../install.ts";
import type { Manifest, ModuleDrift } from "../manifest.ts";
import { CONTRACT_TEST, PATH_MODULE } from "../thin.ts";
import { rootDeviations, stepDeviations } from "./adopt.ts";
import { type Deviation, repoDeviations } from "./adopt-checks.ts";
import type { Finding } from "./doctor.ts";

const PACKAGE_AGENTS_MAX_BYTES = 2048;
const PROMPT_MAX_BYTES = 6144;
const JOB_KINDS = [
  "bugfix",
  "feature",
  "release",
  "blog",
  "insights",
  "growth",
  "keywords",
  "security",
  "support",
  "kit-update",
  "extended",
  "followup",
  "custom",
];
/**
 * Same vocabulary as a gate step's `host`: the probed capabilities plus any name of your own (`buildq`, declared in
 * `KIT_HOST_CAPS`), so only the shape of a name is checked: one comma-free token `KIT_HOST_CAPS` can list.
 */
const CAPABILITY_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const JOB_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Config files that are never the production config. `wrangler.jsonc` is handled apart: only its non-production envs. */
export const NONPROD_CONFIGS = [
  ".dev.vars",
  ".dev.vars.example",
  ".env.example",
  ".env.development",
  ".env.preview",
  ".env.staging",
  ".env.test",
  "Config/Debug.xcconfig",
];
/** Native build settings of a non-production build: `Debug.xcconfig`, `debug.properties`, `gradle-preview.properties`. */
const NONPROD_NATIVE = /(^|[/._-])(debug|dev|development|preview|staging|test)[^/]*\.(xcconfig|properties)$/i;
const WATCH_KEY = "WATCH_KEY|kit\\.watchKey";
/** The ledger credential: a server secret, so in a build setting or a plain edge variable it is always misplaced. */
const CASHBOOK_KEY = "CASHBOOK_SECRET|SPEND_SECRET|SPEND_GUARD_SECRET";

/** Names among `names` (a regex alternation) that a config text sets to a non-empty value. Values are not kept. */
function keysSet(text: string, names: string): string[] {
  const lines = text.matchAll(new RegExp(`^\\s*(?:export\\s+)?(${names})\\s*[=:](.*)$`, "gm"));
  // Empty once an inline comment and quotes are removed = not set.
  return [...lines]
    .filter((m) => (m[2] ?? "").replace(/\s(#|\/\/).*$/, "").replace(/["'\s]/g, "") !== "")
    .map((m) => m[1] ?? "");
}

/** JSON with comments and trailing commas (a hosting config), or null when it does not parse. */
export function parseJsonc(text: string): unknown {
  try {
    const plain = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m.startsWith('"') ? m : ""));
    return JSON.parse(plain.replace(/,(\s*[}\]])/g, "$1"));
  } catch {
    return null;
  }
}

/** `[environment, variable]` for every key a non-production environment of a wrangler.jsonc holds in its plain vars. */
function wranglerEnvKeys(text: string): [string, string][] {
  type Wrangler = { env?: Record<string, { vars?: Record<string, unknown> } | null> } | null;
  const keys = new RegExp(`^(${WATCH_KEY}|${CASHBOOK_KEY})$`);
  return Object.entries((parseJsonc(text) as Wrangler)?.env ?? {}).flatMap(([name, env]) =>
    name === "production"
      ? []
      : Object.entries(env?.vars ?? {})
          .filter(([key, value]) => keys.test(key) && String(value ?? "").trim() !== "")
          .map(([key]): [string, string] => [name, key]),
  );
}

/**
 * Telemetry is sent only from production, so the watch ingest key may exist only in the production config: a key in
 * a preview, development or test config makes that environment able to write into the production project. Native
 * build settings and plain edge variables of a non-production build are checked for the ledger credential too.
 * Values are read to test emptiness only and never printed.
 */
/**
 * Directories the environment checks cover: every pack path plus every directory with a tracked hosting config. A
 * package no pack covers (an adopted product's extra app) deploys too, and was silently skipped by these checks.
 */
export function deployDirs(manifest: Manifest, files: string[]): string[] {
  const hosted = files
    .filter((file) => /\/wrangler\.jsonc$/.test(file) && !/(^|\/)(kit|node_modules)\//.test(file))
    .map((file) => file.slice(0, -"/wrangler.jsonc".length));
  return [
    ...new Set([...Object.values(manifest.platforms).flatMap((platform) => Object.values(platform.paths)), ...hosted]),
  ].sort();
}

export function checkWatchKeys(root: string, manifest: Manifest, files: string[], findings: Finding[]): void {
  const found = (path: string, where: string, name: string) =>
    findings.push({
      id: "watch-key-nonprod",
      severity: "error",
      path,
      message: new RegExp(`^(${CASHBOOK_KEY})$`).test(name)
        ? `${name} is set in ${where}: the ledger credential is a server secret, never a build setting or a plain variable`
        : `${name} is set in ${where}: the ingest key belongs in the production config only`,
    });
  for (const dir of deployDirs(manifest, files)) {
    const wrangler = readText(join(root, dir, "wrangler.jsonc"));
    for (const [env, name] of wrangler ? wranglerEnvKeys(wrangler) : [])
      found(`${dir}/wrangler.jsonc`, `env.${env}.vars`, name);
    const native = files.filter((file) => file.startsWith(`${dir}/`) && NONPROD_NATIVE.test(file));
    for (const path of new Set([...NONPROD_CONFIGS.map((file) => `${dir}/${file}`), ...native])) {
      const isNative = /\.(xcconfig|properties)$/.test(path);
      for (const name of keysSet(
        readText(join(root, path)) ?? "",
        isNative ? `${WATCH_KEY}|${CASHBOOK_KEY}` : WATCH_KEY,
      ))
        found(path, isNative ? "a non-production build setting file" : "a non-production file", name);
    }
  }
}

/**
 * Modules from the pin (from-pin.ts): `.kit/pin` points at exactly the pinned revision, and that revision is
 * installed here (a warning: a build on this host would not find the code).
 */
export function checkPinLink(root: string, manifest: Manifest, findings: Finding[]): void {
  const problem = pinLinkProblem(root, manifest);
  if (problem) findings.push({ id: "pin-link", severity: "error", path: ".kit/pin", message: problem });
  else if (manifest.kit.fromPin?.length && !existsSync(join(PIN_ROOT, manifest.kit.commit, "KIT_RELEASE.json")))
    findings.push({
      id: "pin-link-not-installed",
      severity: "warn",
      path: ".kit/pin",
      message: `the pinned revision is not installed at ${PIN_ROOT}/${manifest.kit.commit}: builds here cannot read the modules from the pin (kit-release install --repo .)`,
    });
  else if (manifest.kit.fromPin?.length && !existsSync(join(PIN_ROOT, manifest.kit.commit, "packages")))
    findings.push({
      id: "pin-link-no-packages",
      severity: "warn",
      path: ".kit/pin",
      message: `the pinned revision at ${PIN_ROOT}/${manifest.kit.commit} has no packages/ (installed by an older kit-release): run kit-release install --repo . with a kit-release that lists the feature "packages"`,
    });
}

/**
 * A file of a native SDK module (thin.ts PATH_MODULE: watch/kotlin, watch/swift, ...) whose whole directory a thin copy
 * left out because the product's build does not name it (the product ships its own SDK copy): its contract test belongs
 * to the pin, not to the product.
 */
export function thinDroppedNative(root: string, check: string): boolean {
  const module = /^kit\/core\/([a-z0-9-]+\/[a-z0-9-]+)\//.exec(check)?.[1];
  return !!module && PATH_MODULE.test(module) && !existsSync(join(root, "kit/core", module));
}

/**
 * A wiring check under a module from the pin: it exists in the pinned revision (read through `.kit/pin`), or that
 * revision is not installed here (checkPinLink warns once for that).
 */
function pinnedCheck(root: string, manifest: Manifest, check: string): boolean {
  const ids = manifest.kit.vendor === "sdk" ? (manifest.kit.fromPin ?? []) : [];
  // the module that holds the path: the longest installed id (watch/swift, not watch)
  const id = Object.keys(manifest.modules)
    .sort((a, b) => b.length - a.length)
    .find((m) => check.startsWith(`kit/core/${m}/`));
  if (!id || !ids.includes(id)) return false;
  if (!existsSync(join(PIN_ROOT, manifest.kit.commit, "KIT_RELEASE.json"))) return true;
  return existsSync(join(root, ".kit/pin/core", check.slice("kit/core/".length)));
}

/** What a pack declares and is cheap to verify: its contract tests exist, package notes stay short. */
export function checkWiring(root: string, manifest: Manifest, files: string[], findings: Finding[]): void {
  for (const pack of installedPacks(root, manifest)) {
    // thin vendoring: contract tests run from the pinned revision (gates run.ts pinnedContract), also those of a module
    // from the pin
    for (const check of pack.wire?.checks ?? [])
      if (
        !existsSync(join(root, check)) &&
        !(manifest.kit.vendor === "sdk" && (CONTRACT_TEST.test(check) || thinDroppedNative(root, check))) &&
        !pinnedCheck(root, manifest, check)
      )
        findings.push({
          id: "wire-check-missing",
          severity: "error",
          path: check,
          message: `wiring check of ${pack.id}`,
        });
  }
  // Every package note, whether a pack covers the package or not.
  for (const path of files.filter((file) => /\/AGENTS\.md$/.test(file) && !/^(kit|\.agents|\.kit)\//.test(file))) {
    const bytes = statSync(join(root, path)).size;
    if (bytes > PACKAGE_AGENTS_MAX_BYTES)
      findings.push({
        id: "package-agents-too-large",
        severity: "warn",
        path,
        message: `${bytes} bytes; the limit for a package AGENTS.md is ${PACKAGE_AGENTS_MAX_BYTES}`,
      });
  }
}

/**
 * Autopilot in kit.config.ts: job ids unique and valid, known kinds and capabilities, prompts present and short,
 * an agent command when jobs exist, report sinks that name an environment variable instead of holding a URL.
 */
export function checkAutopilot(root: string, config: KitConfig, findings: Finding[]): void {
  const seen = new Set<string>();
  const bad = (message: string, id = "autopilot-job") =>
    findings.push({ id, severity: "error", path: "kit.config.ts", message });
  const jobs = config.autopilot?.jobs ?? [];
  if (jobs.length && !config.autopilot?.agent?.command?.trim() && !process.env.KIT_AUTOPILOT_AGENT)
    findings.push({
      id: "autopilot-agent",
      severity: "warn",
      path: "kit.config.ts",
      message: "jobs are declared but autopilot.agent.command is empty (skill kit-agent-host)",
    });
  for (const sink of config.autopilot?.report?.sinks ?? [])
    if ((sink.type === "webhook" || sink.type === "mail") && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(sink.urlEnv))
      bad("report sink urlEnv must be the name of an environment variable, not the URL itself", "autopilot-report");
  // listen/trigger and the urgent precheck read watch: without a url they fail only at run time ("watch url or
  // read token not set"), after the cut-over, so name it here.
  const urgent =
    !!config.autopilot?.trigger ||
    jobs.some((j) => typeof j !== "string" && /urgent-precheck/.test(("precheck" in j && j.precheck) || ""));
  const services = (config as { services?: { watch?: { url?: string } } }).services;
  if (urgent && !config.autopilot?.watch?.url && !services?.watch?.url && !process.env.WATCH_URL)
    findings.push({
      id: "autopilot-watch-url",
      severity: "warn",
      path: "kit.config.ts",
      message: "autopilot trigger/urgent precheck need watch: set services.watch.url (or autopilot.watch.url)",
    });
  // Watch marks an issue urgent and waits for the product's taker (`autopilot listen` from `trigger`, or a job with
  // the urgent precheck). Agent jobs without either leave every urgent issue "nobody on it" on the Hub.
  if (jobs.length && config.autopilot?.agent?.command?.trim() && !urgent)
    findings.push({
      id: "autopilot-no-urgent-taker",
      severity: "warn",
      path: "kit.config.ts",
      message:
        "no job takes urgent Watch issues: set autopilot.trigger to a bugfix-kind job with the urgent precheck (kit/core/autopilot/src/urgent-precheck.ts)",
    });
  for (const entry of jobs) {
    const job = typeof entry === "string" ? { id: entry, kind: entry } : entry;
    if (!JOB_ID.test(job.id)) bad(`job id "${job.id}" must match [a-z0-9-]`);
    if (seen.has(job.id)) bad(`duplicate job id "${job.id}"`);
    seen.add(job.id);
    if (!JOB_KINDS.includes(job.kind)) bad(`job ${job.id}: unknown kind "${job.kind}" (${JOB_KINDS.join(", ")})`);
    const needs = "needs" in job ? (job.needs ?? []) : [];
    for (const cap of needs.filter((n) => !CAPABILITY_NAME.test(n)))
      bad(`job ${job.id}: "${cap}" is not a capability name (lowercase letters, digits, . _ -; as in KIT_HOST_CAPS)`);
    const prompt = "prompt" in job ? job.prompt : undefined;
    if (!prompt) continue;
    if (!existsSync(join(root, prompt))) bad(`job ${job.id}: prompt file ${prompt} does not exist`);
    else if (statSync(join(root, prompt)).size > PROMPT_MAX_BYTES)
      bad(`job ${job.id}: prompt ${prompt} is over ${PROMPT_MAX_BYTES} bytes`);
  }
}

/**
 * The configured hooks are only enforcement once git runs them: the hooks dir of this checkout must hold the kit stub
 * (`scripts/hooks-install.ts`, run by `prepare`), which runs the lefthook of the worktree in use. A hook written by
 * `lefthook install` names the absolute lefthook path of the worktree that installed it and stops working (or
 * passes silently) once that worktree is removed. Returns a problem, or null (installed, or not a git checkout root).
 */
export function installedHooks(root: string): { path: string; message: string } | null {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8", env: gitEnv() });
  if (top.status !== 0 || realpathSync(top.stdout.trim()) !== realpathSync(root)) return null;
  const dir = hooksDir(root);
  if (!dir) return null;
  const fix = "run `bun install` (its `prepare` script runs kit/core/cli/scripts/hooks-install.ts)";
  for (const hook of ["pre-commit", "pre-push"]) {
    const text = readText(join(dir, hook));
    if (text === undefined || text === null)
      return { path: `.git/hooks/${hook}`, message: `${hook} hook not installed: ${fix}` };
    if (!text.includes(HOOK_MARKER))
      return {
        path: `.git/hooks/${hook}`,
        message: `${hook} hook is not the kit stub (a \`lefthook install\` hook is bound to the worktree that installed it): ${fix}`,
      };
  }
  if (!existsSync(join(root, "node_modules", ".bin", "lefthook")))
    return {
      path: "node_modules/.bin/lefthook",
      message: `lefthook is not installed in this checkout, so every commit and push is refused: ${fix}`,
    };
  return null;
}

/**
 * A fresh clone or worktree gets the kit stubs only from `bun install` running `prepare`: an adopted repo whose
 * `prepare` does not run hooks-install (directly or from the script it calls) has hooks that work on one machine and
 * are missing or worktree-bound everywhere else.
 */
export function prepareInstallsHooks(root: string): boolean {
  const prepare = tryReadJson<{ scripts?: Record<string, unknown> }>(join(root, "package.json"))?.scripts?.prepare;
  if (typeof prepare !== "string") return false;
  if (prepare.includes("hooks-install")) return true;
  return prepare
    .split(/\s+/)
    .filter((word) => /\.(ts|js|mjs|sh)$/.test(word))
    .some((file) => (readText(join(root, file)) ?? "").includes("hooks-install"));
}

type HookCommand = { run?: unknown; skip?: unknown };
type HookConfig = {
  extends?: unknown;
  "pre-push"?: { skip?: unknown; commands?: Record<string, HookCommand>; jobs?: HookCommand[] };
};

/** Inspect the active pre-push commands, including local presets, without executing a hook or fetching config. */
function hasPushGate(root: string): boolean {
  return pushRuns(root).some((run) =>
    /(?:^|&&|\|\||;|\n)\s*(?:bun\s+run\s+gate:(?:fast|full)|(?:bun\s+run\s+)?kit\s+gate\s+(?:fast|full)|bun\s+kit\/core\/cli\/src\/main\.ts\s+gate\s+(?:fast|full))(?=$|\s|[;&|])/.test(
      run,
    ),
  );
}

/** A tracked generated `.kit/map.md`: every `kit map` refresh dirties the checkout (gate status then needs a rerun). */
export function checkTrackedMap(root: string, findings: Finding[]): void {
  const r = spawnSync("git", ["ls-files", "--error-unmatch", "--", ".kit/map.md"], {
    cwd: root,
    encoding: "utf8",
    env: gitEnv(),
  });
  if (r.status !== 0) return;
  findings.push({
    id: "map-tracked",
    severity: "warn",
    path: ".kit/map.md",
    message:
      "the generated map is tracked, so `kit map` dirties the tree: add /.kit/map.md to .gitignore and run " +
      "`git rm --cached .kit/map.md` (the local file stays)",
  });
}

/** The `run` lines of every active (not skipped) pre-push command; [] when the config cannot be read. */
export function pushRuns(root: string): string[] {
  const commands = new Map<string, HookCommand>();
  const seen = new Set<string>();
  let jobs: HookCommand[] = [];
  let skip: unknown;
  const load = (path: string): void => {
    if (seen.has(path)) return;
    seen.add(path);
    const text = readText(path);
    if (!text) return;
    const config = Bun.YAML.parse(text) as HookConfig | null;
    const parents = Array.isArray(config?.extends) ? config.extends : [config?.extends];
    for (const parent of parents) {
      if (typeof parent !== "string") continue;
      const file = resolve(root, parent);
      const local = relative(root, file);
      if (!isAbsolute(local) && !/^\.\.(?:[/\\]|$)/.test(local)) load(file);
    }
    const hook = config?.["pre-push"];
    if (!hook) return;
    if (hook.skip !== undefined) skip = hook.skip;
    for (const [name, command] of Object.entries(hook.commands ?? {}))
      commands.set(name, { ...commands.get(name), ...command });
    if (Array.isArray(hook.jobs)) jobs = hook.jobs;
  };
  try {
    load(join(root, "lefthook.yml"));
    if (skip === true) return [];
    return [...commands.values(), ...jobs]
      .filter((command) => command?.skip !== true && typeof command?.run === "string")
      .map((command) => command.run as string);
  } catch {
    return [];
  }
}

/**
 * Local enforcement (there is no CI), through paths that work with any agent tool: AGENTS.md tells the agent to
 * run the fast gate before it finishes, and the git hooks run a gate before a push.
 */
export function checkEnforcement(root: string, manifest: Manifest, config: KitConfig, findings: Finding[]): void {
  const warn = (id: string, path: string, message: string) => findings.push({ id, severity: "warn", path, message });
  if (!/gate[: ]fast/.test(readText(join(root, "AGENTS.md")) ?? ""))
    warn("fast-gate-rule-missing", "AGENTS.md", "does not tell the agent to run `bun run gate:fast` before finishing");
  if (!hasPushGate(root))
    warn("git-hooks-missing", "lefthook.yml", "no pre-push hook running `kit gate fast` (or `kit gate full`)");
  else {
    const installed = installedHooks(root);
    if (installed) warn("git-hooks-not-installed", installed.path, installed.message);
    // Merge freeze while a release runs (docs/standards/release-contract.md rule 2): the kit preset has it; a
    // lefthook.yml that does not extend the preset must run it itself.
    if (
      existsSync(join(root, "kit/core/cli/scripts/hook-release-freeze.ts")) &&
      !pushRuns(root).some((run) => run.includes("hook-release-freeze.ts"))
    )
      warn(
        "hooks-release-freeze-missing",
        "lefthook.yml",
        "no pre-push command runs kit/core/cli/scripts/hook-release-freeze.ts (with `use_stdin: true`), so a push to main can land in the middle of a release: extend kit/core/config/lefthook.base.yml or add the command",
      );
    if (existsSync(join(root, "kit/core/cli/scripts/hooks-install.ts")) && !prepareInstallsHooks(root))
      warn(
        "hooks-prepare-missing",
        "package.json",
        'no `prepare` script runs the kit hook installer, so a fresh clone or worktree gets no hooks (or worktree-bound ones): add `"prepare": "bun kit/core/cli/scripts/hooks-install.ts"` (or call it from your prepare script)',
      );
  }
  // The platform repo is where the company block comes from.
  if (manifest.kind === "platform") return;
  const company = companyBlock(root, config, false);
  if (company.state === "updated" || company.state === "missing")
    warn(
      "company-block-stale",
      "AGENTS.md",
      `company block is ${company.state === "missing" ? "missing" : "out of date"}: ${company.hint}`,
    );
}

const ADOPT_TAG = "(recorded by kit adopt)";
/** Kinds whose recorded path is one sample of many: the kind still being found means the line is still open. */
const SAMPLED = new Set(["coverage-thresholds", "direct-sdk-import", "long-files", "pack-step-fallback"]);
/** A layout fact, not a deviation from a standard: the manifest records real package paths by design. */
const FACTS = new Set(["package-path"]);

/**
 * Lines `kit adopt` wrote into `.kit/customizations.md` are adoption debt, not explained customizations: each is
 * re-checked with the same code adopt used. Gone now: `customization-stale` (delete the line). Still found, or not
 * re-checkable from the repo alone: `adopt-debt` until it is fixed or the tag is replaced by the reason it stays.
 */
export function checkAdoptDebt(
  root: string,
  manifest: Manifest,
  files: string[],
  modules: Record<string, ModuleDrift>,
  gradual: Deviation[],
  findings: Finding[],
): void {
  const lines = (readText(join(root, ".kit", "customizations.md")) ?? "")
    .split("\n")
    .map((line) => /^- ([a-z-]+)(?: `([^`]+)`)?: .*\(recorded by kit adopt\)\s*$/.exec(line))
    .filter((m) => m !== null);
  if (!lines.length) return;
  const now: Deviation[] = [...gradual];
  repoDeviations(root, files, now);
  rootDeviations(root, now);
  for (const pack of installedPacks(root, manifest))
    stepDeviations(root, pack, manifest.platforms[pack.id]?.paths ?? {}, now);
  for (const module of Object.values(modules)) {
    for (const path of module.customized) now.push({ kind: "core-customized", path, detail: "" });
    for (const path of module.deleted) now.push({ kind: "core-deleted", path, detail: "" });
  }
  for (const path of files.filter((file) => file.startsWith("kit/core/")))
    now.push({ kind: "core-extra", path, detail: "" });
  const rechecked = new Set([
    ...["own-copy", "coverage-thresholds", "direct-sdk-import", "script-uses-vendored", "missing-gate-script"],
    ...["agents-too-large", "long-files", "hosted-ci", "missing-file", "missing-block", "pack-step-unrunnable"],
    ...["pack-step-fallback", "deploy-not-gradual", "health-no-version", "core-customized", "core-deleted"],
    "core-extra",
  ]);
  for (const [, kind = "", path] of lines) {
    if (FACTS.has(kind)) continue;
    const open = now.some((d) => d.kind === kind && (!path || SAMPLED.has(kind) || d.path === path));
    const stale = rechecked.has(kind) && !open;
    findings.push({
      id: stale ? "customization-stale" : "adopt-debt",
      severity: "warn",
      path: path ?? ".kit/customizations.md",
      message: stale
        ? `${kind} ${ADOPT_TAG} is resolved: delete the line from .kit/customizations.md`
        : `${kind} ${ADOPT_TAG} is still open: fix it, or replace the tag with the reason the product needs it`,
    });
  }
}
