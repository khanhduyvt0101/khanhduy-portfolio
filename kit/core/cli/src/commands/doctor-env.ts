import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ENVIRONMENT_ALIASES, ENVIRONMENTS } from "../../../config/src/environment.ts";
import { readText, tryReadJson } from "../fsx.ts";
import type { Manifest } from "../manifest.ts";
import type { Finding } from "./doctor.ts";
import { deployDirs, NONPROD_CONFIGS, parseJsonc } from "./doctor-checks.ts";
import type { Fleet } from "./fleet.ts";

/**
 * The environment rules that are cheap to check (`docs/standards/environments.md`): no implicit deploy target, no
 * non-production environment bound to a production store, no foreign product's non-production name in the repo.
 */
type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Data stores of a hosting config: binding list -> the keys that identify the store. */
const STORES: Record<string, string[]> = {
  d1_databases: ["database_id", "database_name"],
  kv_namespaces: ["id"],
  r2_buckets: ["bucket_name"],
  hyperdrive: ["id"],
  vectorize: ["index_name"],
};
/** An id nobody filled in yet (the templates ship zeros). */
const PLACEHOLDER = /^[0-]*$/;

/** `kind:value` of every store a config scope binds -> the binding name, for the message. */
function stores(scope: unknown): Map<string, string> {
  const found = new Map<string, string>();
  if (!isObject(scope)) return found;
  for (const [kind, keys] of Object.entries(STORES))
    for (const entry of Array.isArray(scope[kind]) ? (scope[kind] as unknown[]) : [])
      for (const key of keys) {
        const value = isObject(entry) ? String(entry[key] ?? "").trim() : "";
        if (!PLACEHOLDER.test(value))
          found.set(`${kind}:${value}`, `${kind} ${String((entry as Json).binding ?? key)}`);
      }
  return found;
}

/** Binding names of every store declared in any scope of a hosting config. */
function storeBindings(config: Json): Set<string> {
  const names = new Set<string>();
  for (const scope of [config, ...Object.values(isObject(config.env) ? config.env : {})])
    for (const kind of Object.keys(STORES))
      for (const entry of isObject(scope) && Array.isArray(scope[kind]) ? (scope[kind] as unknown[]) : [])
        if (isObject(entry) && typeof entry.binding === "string") names.add(entry.binding);
  return names;
}

const SOURCE = /\.(ts|tsx|js|jsx|mjs)$/;
const GENERATED = /(^|\/)(worker-configuration\.d\.ts|[^/]+\.d\.ts)$/;

/** A store that is declared but never named in the package's code costs nothing and misleads: report it. */
function checkUnusedStores(root: string, dir: string, config: Json, files: string[], findings: Finding[]): void {
  const bindings = storeBindings(config);
  if (!bindings.size) return;
  const sources = files.filter((file) => file.startsWith(`${dir}/`) && SOURCE.test(file) && !GENERATED.test(file));
  const code = sources.map((file) => readText(join(root, file)) ?? "").join("\n");
  for (const binding of [...bindings].sort())
    if (!new RegExp(`\\b${binding}\\b`).test(code))
      findings.push({
        id: "store-unused",
        severity: "warn",
        path: `${dir}/wrangler.jsonc`,
        message: `store binding ${binding} is declared but no source file in ${dir} names it: remove it, or create a store only when the code needs one (docs/standards/storage.md)`,
      });
}

const NAMES_TARGET = new RegExp(`\\b(${ENVIRONMENTS.join("|")})\\b`);
const DEPLOY_SCRIPT = /^(deploy|migrate|seed)(:|$)/;

/** `APP_ENV=prod`, `WATCH_ENVIRONMENT = staging`: a variable that names the environment (not `NODE_ENV`). */
const ENV_LINE =
  /^\s*(?:export\s+)?((?!NODE_ENV\b)[A-Za-z_.]*ENV(?:IRONMENT)?)\s*[=:]\s*["']?([A-Za-z]+)["']?\s*(?:(?:#|\/\/).*)?$/gm;
const ENV_NAME = /^(?!NODE_ENV$)[A-Za-z_.]*ENV(?:IRONMENT)?$/;

/** An old environment name in a config file is `unknown` at run time (telemetry off): report the name it becomes. */
function checkAliases(root: string, dir: string, files: string[], findings: Finding[]): void {
  const alias = (path: string, name: string, value: unknown) => {
    const becomes = ENVIRONMENT_ALIASES[String(value)];
    if (becomes)
      findings.push({
        id: "env-alias",
        severity: "warn",
        path,
        message: `${name} is "${value}": rename the value to "${becomes}" (an alias resolves to unknown at run time)`,
      });
  };
  const tracked = files.filter((file) => file.startsWith(`${dir}/`) && /\.(xcconfig|properties)$/.test(file));
  const named = [".env", ".env.production", ".dev.vars", ...NONPROD_CONFIGS].map((file) => `${dir}/${file}`);
  for (const path of new Set([...named, ...tracked]))
    for (const line of (readText(join(root, path)) ?? "").matchAll(ENV_LINE)) alias(path, line[1] ?? "", line[2]);
  const config = parseJsonc(readText(join(root, dir, "wrangler.jsonc")) ?? "");
  if (!isObject(config)) return;
  for (const scope of [config, ...Object.values(isObject(config.env) ? config.env : {})])
    for (const [name, value] of Object.entries(isObject(scope) && isObject(scope.vars) ? scope.vars : {}))
      if (ENV_NAME.test(name)) alias(`${dir}/wrangler.jsonc`, name, value);
}

export function checkEnvironments(root: string, manifest: Manifest, files: string[], findings: Finding[]): void {
  for (const dir of deployDirs(manifest, files)) {
    checkAliases(root, dir, files, findings);
    const scripts = tryReadJson<{ scripts?: Record<string, string> }>(join(root, dir, "package.json"))?.scripts ?? {};
    for (const [name, command] of Object.entries(scripts))
      if (DEPLOY_SCRIPT.test(name) && !NAMES_TARGET.test(`${name} ${command}`))
        findings.push({
          id: "deploy-no-target",
          severity: "error",
          path: `${dir}/package.json`,
          message: `script "${name}" names no environment: put the target in the script name and pass it on (${ENVIRONMENTS.join(", ")})`,
        });

    const path = `${dir}/wrangler.jsonc`;
    const config = parseJsonc(readText(join(root, path)) ?? "");
    if (!isObject(config)) continue;
    const envs = isObject(config.env) ? config.env : {};
    checkUnusedStores(root, dir, config, files, findings);
    if (typeof config.main === "string")
      findings.push({
        id: "deploy-no-target",
        severity: "error",
        path,
        message:
          "the top level is deployable, so a command without an environment deploys it: move it into env.production and leave no `main` at the top level",
      });
    // Production = env.production, or the top level of a config that still deploys from there.
    const production = stores(isObject(envs.production) ? envs.production : config);
    for (const [name, scope] of Object.entries(envs)) {
      if (name === "production") continue;
      for (const [store, binding] of stores(scope))
        if (production.has(store))
          findings.push({
            id: "env-store-shared",
            severity: "error",
            path,
            message: `env.${name} binds a production store (${binding}): a non-production environment needs its own`,
          });
    }
  }
}

const NONPROD = ["staging", "stage", "preview", "dev", "development", "test", "sandbox"];
const NONPROD_HOST = new RegExp(`(^|[.-])(${NONPROD.join("|")})([.-]|$)`);
const HOSTNAME = /\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+\b/g;
const IDENTIFIER = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;
const SCAN_MAX_BYTES = 262_144;
const NOT_SCANNED = /^(kit\/core|\.kit|\.agents|node_modules)\/|(^|\/)(bun\.lock|package-lock\.json|pnpm-lock\.yaml)$/;
const BINARY = /\.(png|jpe?g|gif|webp|ico|icns|pdf|zip|gz|woff2?|ttf|otf|mp[34]|mov|sqlite|db|keystore|jks|p12)$/i;

/**
 * A consumer reaches another product only through its production entry in fleet.json. This reports what looks like
 * the provider's non-production side in this repo: a non-production hostname under the provider's domain, or the
 * provider's credential name with a non-production word in it. A heuristic, so a warning. Names only, never values.
 */
export function checkForeignNonprod(
  root: string,
  own: string,
  fleet: Fleet,
  files: string[],
  findings: Finding[],
): void {
  const providers = fleet.products.flatMap((product) => {
    if (product.id === own || !product.provides) return [];
    let host = "";
    try {
      host = new URL(product.provides.entry).hostname;
    } catch {
      // a command name: only the credential rule applies
    }
    const labels = host.split(".");
    return [
      {
        id: product.id,
        host,
        domain: labels.length > 2 ? labels.slice(1).join(".") : host,
        marks: [product.id, labels[0] ?? ""].filter(Boolean),
        credential: product.provides.credential.split("_"),
      },
    ];
  });
  if (providers.length === 0) return;
  const reported = new Set<string>();
  const report = (path: string, name: string, provider: string) => {
    if (reported.has(`${path}:${name}`)) return;
    reported.add(`${path}:${name}`);
    findings.push({
      id: "foreign-nonprod",
      severity: "warn",
      path,
      message: `${name} looks like a non-production name of product "${provider}": use its production entry in fleet.json`,
    });
  };
  for (const file of files) {
    if (NOT_SCANNED.test(file) || BINARY.test(file) || statSync(join(root, file)).size > SCAN_MAX_BYTES) continue;
    const text = readFileSync(join(root, file), "utf8");
    for (const provider of providers) {
      if (provider.domain)
        for (const name of text.toLowerCase().match(HOSTNAME) ?? [])
          if (
            name !== provider.host &&
            name.endsWith(`.${provider.domain}`) &&
            NONPROD_HOST.test(name.slice(0, -provider.domain.length - 1)) &&
            provider.marks.some((mark) => name.includes(mark))
          )
            report(file, name, provider.id);
      for (const name of text.match(IDENTIFIER) ?? []) {
        const parts = name.split("_");
        if (
          provider.credential.every((part) => parts.includes(part)) &&
          parts.some((part) => NONPROD.includes(part.toLowerCase()))
        )
          report(file, name, provider.id);
      }
    }
  }
}
