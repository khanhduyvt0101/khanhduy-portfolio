import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGENTS_MAX_BYTES } from "../agents-budget.ts";
import { readText, tryReadJson } from "../fsx.ts";
import { type Finding, findLongFiles } from "./doctor.ts";

export interface Deviation {
  kind: string;
  path?: string;
  detail: string;
  /** `warn`: worth fixing, never blocks the adoption. */
  severity?: "warn";
}

const GATE_SCRIPTS = ["gate:fast", "gate:full", "gate:deploy"];
const TEST_CONFIG = /(^|\/)(vitest\.config\.[cm]?[jt]s|jest\.config\.[cm]?[jt]s|bunfig\.toml)$/;

/** Own copies of what the kit ships as a core module: `[pattern, module, what]`. */
const OWN_COPIES: [RegExp, string, string][] = [
  [/(^|\/)vendor\/watch\/[^/]+$/i, "watch", "vendored watch SDK"],
  [/(^|\/)Vendor\/WatchSDK\/[^/]+$/, "watch/swift", "vendored watch Swift SDK"],
  [/(^|\/)spend-guard\.ts$/, "cashbook", "own spend-guard client"],
];

/** A vendored copy or the CLI its tarball installs, as scripts call them: `[pattern, kit module]`. */
const VENDORED_REFS: [RegExp, string][] = [
  [/(?:vendor\/watch|node_modules\/\.bin\/watch)\b/, "watch"],
  [/Vendor\/WatchSDK\b/, "watch/swift"],
];
const SCRIPT_FILE = /(^|\/)scripts\/.+\.(sh|[cm]?[jt]s|py)$/;
const SCRIPT_MAX_BYTES = 262_144;

/** How an existing repo differs from the kit's standards, from its file list alone. One line per kind of thing. */
export function repoDeviations(root: string, files: string[], deviations: Deviation[]): Record<string, number> {
  const add = (kind: string, path: string | undefined, detail: string) => deviations.push({ kind, path, detail });

  for (const [pattern, module, what] of OWN_COPIES) {
    const hits = files.filter((file) => !file.startsWith("kit/core/") && pattern.test(file));
    const dirs = [...new Set(hits.map((file) => (what.startsWith("vendored") ? file.replace(/\/[^/]+$/, "") : file)))];
    for (const path of dirs) add("own-copy", path, `${what}; the kit module is kit/core/${module}`);
  }

  const thresholds = files.filter(
    (file) => TEST_CONFIG.test(file) && /thresholds|coverageThreshold/.test(readText(join(root, file)) ?? ""),
  );
  if (thresholds.length)
    add(
      "coverage-thresholds",
      thresholds[0],
      `${thresholds.length} test configs enforce coverage (${thresholds.join(", ")}); the kit runs none`,
    );

  // Call sites of an SDK the kit replaces: the size of the wrapper migration.
  const sdkUsers = files.filter(
    (file) =>
      /\.(ts|tsx|js|mjs)$/.test(file) &&
      !file.startsWith("kit/core/") &&
      /from "@(?!kit\/)[\w-]+\/watch[/"]/.test(readText(join(root, file)) ?? ""),
  );
  if (sdkUsers.length)
    add(
      "direct-sdk-import",
      sdkUsers[0],
      `${sdkUsers.length} files import the watch SDK package directly (${sdkUsers.slice(0, 12).join(", ")}${sdkUsers.length > 12 ? ", ..." : ""}); the kit entry is kit/core/watch/js/kit/*`,
    );

  // Scripts that call into a vendored copy: replacing the copy breaks them, and often no gate runs them.
  for (const file of files) {
    if (file.startsWith("kit/core/") || /\.test\.[a-z]+$/.test(file)) continue;
    const isPackage = /(^|\/)package\.json$/.test(file);
    if (!isPackage && !(SCRIPT_FILE.test(file) && statSync(join(root, file)).size <= SCRIPT_MAX_BYTES)) continue;
    const text = isPackage
      ? Object.values(tryReadJson<{ scripts?: Record<string, string> }>(join(root, file))?.scripts ?? {}).join("\n")
      : (readText(join(root, file)) ?? "");
    for (const [pattern, module] of VENDORED_REFS) {
      const hit = pattern.exec(text)?.[0];
      if (hit)
        add("script-uses-vendored", file, `calls ${hit}; rewire it to kit/core/${module} before removing the copy`);
    }
  }

  const scripts = tryReadJson<{ scripts?: Record<string, string> }>(join(root, "package.json"))?.scripts ?? {};
  const missing = GATE_SCRIPTS.filter((name) => !scripts[name]);
  if (missing.length) add("missing-gate-script", "package.json", `no script ${missing.join(", ")}`);

  const notes = ["AGENTS.md", "CLAUDE.md"].find((file) => files.includes(file));
  const notesBytes = notes ? statSync(join(root, notes)).size : 0;
  if (notes && notesBytes > AGENTS_MAX_BYTES)
    add("agents-too-large", notes, `${notesBytes} bytes; the kit limit for AGENTS.md is ${AGENTS_MAX_BYTES}`);

  const long: Finding[] = [];
  findLongFiles(root, 500, [], long);
  if (long.length)
    add("long-files", long[0]?.path, `${long.length} hand-written files over 500 lines (kit doctor lists them)`);

  // Hosted CI of any forge: GitHub Actions, Forgejo Actions, Gitea Actions.
  const ciDirs = [".github/workflows/", ".forgejo/workflows/", ".gitea/workflows/"];
  const ciFiles = files.filter((file) => ciDirs.some((d) => file.startsWith(d)));
  const workflows = ciFiles.length;
  const ciDir = ciDirs.find((d) => ciFiles[0]?.startsWith(d))?.replace(/\/$/, "") ?? ".github/workflows";
  if (workflows) add("hosted-ci", ciDir, `${workflows} workflow files; kit checks run locally`);

  return { agentsBytes: notesBytes, longFiles: long.length, workflows, coverageConfigs: thresholds.length };
}

const ROLLOUT_REF = /@kit\/rollout|kit\/core\/rollout/;
const DIRECT_DEPLOY = /wrangler[^\n]*\b(?:deploy|versions\s+deploy)\b|\bdeployAll\(/;
/** A Discord bot package (discord.js dependency) whose deploy (re)starts the process: every server moves at once. */
const BOT_RESTART =
  /\b(?:systemctl\s+(?:restart|start|reload)|docker\s+(?:compose\s+up|restart|run)|pm2\s+(?:restart|reload|start))\b/;
const SKIPPED = (file: string) => file.startsWith("kit/") || /(^|\/)(node_modules|test|tests|__tests__)\//.test(file);
const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.\.?\/[^"']+)["']/g;

const DECLARATION = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class)\s+([\w$]+)/;

/**
 * The part of an imported module a script can reach: module-level lines plus the top-level declarations it names,
 * then (to a fixpoint) the declarations those use. A helper file that also holds an unrelated deploy function (a
 * preview upload next to a config writer) is not a deploy path of a script that only imports the writer.
 */
export function reachedPart(text: string, names: string[]): string {
  const chunks: { name: string | null; lines: string[] }[] = [{ name: null, lines: [] }];
  for (const line of text.split("\n")) {
    const name = DECLARATION.exec(line)?.[1];
    if (name) chunks.push({ name, lines: [line] });
    else chunks.at(-1)?.lines.push(line);
  }
  const wanted = new Set(names);
  const kept = new Set(chunks.filter((c) => c.name === null || wanted.has(c.name)));
  for (let grew = true; grew; ) {
    grew = false;
    const body = [...kept].map((c) => c.lines.join("\n")).join("\n");
    for (const c of chunks)
      if (c.name && !kept.has(c) && new RegExp(`\\b${c.name.replace(/\$/g, "\\$")}\\b`).test(body)) {
        kept.add(c);
        grew = true;
      }
  }
  return chunks
    .filter((c) => kept.has(c))
    .map((c) => c.lines.join("\n"))
    .join("\n");
}

/** Names a script imports from `spec` with `import { a, b as c } from "spec"`; null = the whole module (default, `*`). */
function importedNames(text: string, spec: string): string[] | null {
  const quoted = spec.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const named = new RegExp(`import\\s+(?:type\\s+)?\\{([^}]*)\\}\\s*from\\s*["']${quoted}["']`).exec(text);
  if (!named) return null;
  return (named[1] ?? "")
    .split(",")
    .map(
      (part) =>
        part
          .trim()
          .replace(/^type\s+/, "")
          .split(/\s+as\s+/)[0]
          ?.trim() ?? "",
    )
    .filter(Boolean);
}

/**
 * A script and the local files it imports (relative specifiers, `depth` levels), as `[path, text]`. An imported file
 * contributes only what the importer reaches (`reachedPart`), so its unrelated functions are not judged.
 */
function scriptWithImports(
  path: string,
  depth = 2,
  seen = new Set<string>(),
  names: string[] | null = null,
): [string, string][] {
  if (seen.has(path)) return [];
  seen.add(path);
  const full = readText(path);
  if (full === null) return [];
  const text = names ? reachedPart(full, names) : full;
  const out: [string, string][] = [[path, text]];
  if (depth <= 0) return out;
  for (const match of text.matchAll(RELATIVE_IMPORT)) {
    const base = join(dirname(path), match[1] as string);
    const candidates = [
      base,
      base.replace(/\.js$/, ".ts"),
      ...[".ts", ".js", ".mts", ".mjs"].flatMap((ext) => [base + ext, join(base, `index${ext}`)]),
    ];
    const found = candidates.find((file) => existsSync(file) && statSync(file).isFile());
    if (found) out.push(...scriptWithImports(found, depth - 1, seen, importedNames(text, match[1] as string)));
  }
  return out;
}

/** A Cloudflare Worker config outside kit code, tests and node_modules (a pack's package or one no pack covers). */
export function hasWorkerConfig(files: string[]): boolean {
  return files.some((file) => /(^|\/)wrangler\.(jsonc?|toml)$/.test(file) && !SKIPPED(file));
}

/**
 * Production deploy paths that bypass the kit's gradual rollout: a `deploy*` package script (not preview, staging or
 * dev) that calls wrangler's deploy itself (or, in a Discord bot package, restarts the bot process), or runs a script file that does (in the file or a local helper it imports,
 * two levels deep), unless one of those files references `kit/core/rollout`.
 */
export function deployWithoutRollout(root: string, files: string[]): Deviation[] {
  const found: Deviation[] = [];
  for (const file of files.filter((f) => /(^|\/)package\.json$/.test(f) && !SKIPPED(f))) {
    const dir = file.replace(/\/?package\.json$/, "") || ".";
    const pkg = tryReadJson<{ scripts?: Record<string, string>; dependencies?: Record<string, string> }>(
      join(root, file),
    );
    const scripts = pkg?.scripts ?? {};
    const bot = Boolean(pkg?.dependencies?.["discord.js"]);
    const deploys = (text: string) => DIRECT_DEPLOY.test(text) || (bot && BOT_RESTART.test(text));
    for (const [name, command] of Object.entries(scripts)) {
      if (!/deploy/i.test(name) || /preview|staging|dev|plan|dry/i.test(`${name} ${command}`)) continue;
      const script = /(?:^|\s)((?:\.\/)?[\w./-]+\.(?:[cm]?[jt]s|sh))(?:\s|$)/.exec(command)?.[1];
      const texts = script ? scriptWithImports(join(root, dir, script)).map(([, text]) => text) : [];
      // The deploy call sits in the script line itself (`... && wrangler deploy && ./x.sh`): name the package.json,
      // not a script file the same line happens to run.
      const inline = deploys(command);
      const viaScript = texts.some(deploys) && !texts.some((text) => ROLLOUT_REF.test(text));
      if (inline || viaScript)
        found.push({
          kind: "deploy-not-gradual",
          path: inline || !script ? file : join(dir, script).replace(/\\/g, "/"),
          severity: "warn",
          detail: bot
            ? `script \`${name}\` restarts the Discord bot for every server at once; release it with the discord pack's scripts/deploy.ts (strategy in kit.config.ts \`release.discord\`: canary servers, health and error gate, hand-off, rollback)`
            : `script \`${name}\`${inline ? ` in ${file} calls the deploy inline and` : ""} deploys to production at 100% at once; replace that call with kit/core/rollout (canary, health, rollback: kit/core/rollout/README.md)`,
        });
    }
  }
  // Standalone deploy scripts no package.json script runs (`ops/deploy-server.sh production`, run by hand or by an
  // agent): same rule, read line by line so `$WRANGLER deploy` (a variable) and comments are handled.
  const reported = new Set(found.map((gap) => gap.path));
  for (const file of files.filter((f) => DEPLOY_SCRIPT.test(f) && !SKIPPED(f) && !reported.has(f))) {
    const texts = scriptWithImports(join(root, file)).map(([, text]) => text);
    // Its own lines first: a script whose own wrangler deploy calls are all `--dry-run` is a plan, not a deploy path.
    const own = (texts[0] ?? "").split("\n").filter((line) => !/^\s*(#|\/\/|\*)/.test(line));
    const ownDeploys = own.filter((line) => /wrangler/i.test(line) && /\b(?:versions\s+)?deploy\b/.test(line));
    if (ownDeploys.length && ownDeploys.every((line) => /--dry-run/.test(line))) continue;
    const deploys = texts.some((text) => text.split("\n").some(directDeployLine) || /\bdeployAll\(/.test(text));
    if (deploys && texts.some((text) => /\bproduction\b/.test(text)) && !texts.some((text) => ROLLOUT_REF.test(text)))
      found.push({
        kind: "deploy-not-gradual",
        path: file,
        severity: "warn",
        detail: `\`${file}\` deploys to production at 100% at once; replace that call with kit/core/rollout (canary, health, rollback: kit/core/rollout/README.md)`,
      });
  }
  return found;
}

/** A deploy script by name, in a scripts directory (not a package's source). */
const DEPLOY_SCRIPT = /(^|\/)(ops|scripts|bin|deploy)\/[^/]*deploy[^/]*\.(?:sh|bash|[cm]?[jt]s)$/i;
/** One wrangler deploy call that is not a dry run, a Pages upload (no traffic split) or a comment. */
function directDeployLine(line: string): boolean {
  if (/^\s*(#|\/\/|\*)/.test(line) || !/wrangler/i.test(line)) return false;
  // `deploy` as a word of its own: a file name such as `wrangler.deploy.toml` is not a deploy call.
  return /(?<![\w./-])(?:versions\s+)?deploy(?![\w./-])/.test(line) && !/--dry-run|\bpages\s+deploy\b/.test(line);
}

const HEALTH_FILE = /(^|\/)[^/]*healthz?[^/]*$/i;
const HEALTH_ROUTE = /["'`]\/healthz["'`]/;
/** Builds a response itself (`c.json(...)`, `Response.json(...)`, `new Response(...)`). */
const BUILDS_RESPONSE = /\.json\s*\(|\bnew\s+Response\s*\(/;
/** Some health handlers return the payload and let the framework serialize it. */
const RETURNS_HEALTH_BODY = /(?:\breturn\s*\{\s*|=>\s*\(\s*\{\s*)["']?(?:ok|status|healthy)["']?\s*:/;
/** Hands the route to a health module (`import { healthz } from "./healthz"`): that module is the handler. */
const IMPORTS_HEALTH = /\bfrom\s*["'][^"']*health[^"']*["']|\bimport\s*\(\s*["'][^"']*health[^"']*["']/i;
const TEST_FILE = /\.(test|spec)\.|(^|\/)(scripts|e2e)\//;

/**
 * Health handlers whose body has no `version`: the rollout still works (2xx = healthy) but cannot prove the version.
 * A health-named handler builds a response or returns a health payload. A name alone also matches schemas and
 * UI components. A router that hands off `/healthz` to a health module is not an inline handler.
 */
export function healthWithoutVersion(root: string, files: string[]): Deviation[] {
  return (
    files
      .filter((file) => /\.(ts|tsx|js|mjs)$/.test(file) && !SKIPPED(file) && !TEST_FILE.test(file))
      .filter((file) => {
        const text = readText(join(root, file)) ?? "";
        if (HEALTH_FILE.test(file)) return BUILDS_RESPONSE.test(text) || RETURNS_HEALTH_BODY.test(text);
        return HEALTH_ROUTE.test(text) && BUILDS_RESPONSE.test(text) && !IMPORTS_HEALTH.test(text);
      })
      // either identity proves which build answered (the rollout compares version and release when present)
      .filter((file) => !/\b(version|release)\b/.test(readText(join(root, file)) ?? ""))
      .map((path) => ({
        kind: "health-no-version",
        path,
        severity: "warn" as const,
        detail:
          "health answer has no `version` or `release`; the rollout accepts any 2xx, but add them so it can prove which version answered (kit/core/rollout/README.md)",
      }))
  );
}
