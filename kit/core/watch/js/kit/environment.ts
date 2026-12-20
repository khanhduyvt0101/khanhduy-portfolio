// Copy of kit/core/config/src/environment.ts, kept byte-identical below this line by the Kit's tests: the watch
// package must not read files outside its own directory (a server installed from its workspace packages lacks them).
/**
 * The one definition of "environment" in the kit (standard: `docs/standards/environments.md`). Four names, the
 * same in every product; the value is declared by the deploy or build configuration and never guessed from a
 * hostname, an IP address or a data directory. Dependency-free: the watch wrappers, cashbook, feedback (through
 * watch), pack scripts and `kit doctor` all read this file.
 */
export const ENVIRONMENTS = ["production", "preview", "development", "test"] as const;
export type KitEnvironment = (typeof ENVIRONMENTS)[number];

/** The variable a JS runtime reads. Native builds declare the same values in the build setting `WATCH_ENVIRONMENT`. */
export const ENVIRONMENT_VAR = "APP_ENV";

/**
 * Names found in repos that predate the kit, with the name each becomes at adoption. Never accepted at run time:
 * `resolveEnvironment` answers `unknown` for them, so a half-migrated config is off instead of mislabelled.
 */
export const ENVIRONMENT_ALIASES: Readonly<Record<string, KitEnvironment>> = {
  prod: "production",
  live: "production",
  staging: "preview",
  stage: "preview",
  previews: "preview",
  sandbox: "preview",
  dev: "development",
  local: "development",
  devtest: "test",
  testing: "test",
  automation: "test",
};

/** The declared environment, or `unknown` when the value is missing or not one of the four names. */
export function resolveEnvironment(value: string | undefined): KitEnvironment | "unknown" {
  const raw = value?.trim().toLowerCase() ?? "";
  return (ENVIRONMENTS as readonly string[]).includes(raw) ? (raw as KitEnvironment) : "unknown";
}

/**
 * The cost-ledger name of an environment (Cashbook `--env`, request label `env`): production -> prod, preview ->
 * staging, test -> test; development and anything undeclared -> dev, so an unknown runner never books prod.
 */
export function costEnv(value: string | undefined): "prod" | "staging" | "dev" | "test" {
  const e = resolveEnvironment(value);
  return e === "production" ? "prod" : e === "preview" ? "staging" : e === "test" ? "test" : "dev";
}

/** True under bun test, vitest, jest or `NODE_ENV=test`. */
export function isTestRunner(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  return env.NODE_ENV === "test" || !!env.VITEST || !!env.BUN_TEST || !!env.JEST_WORKER_ID;
}

/**
 * The target of a deploy, migrate or seed script: its FIRST argument, which must be one of `supported`. There is no
 * default: `null` means the caller prints its usage and exits non-zero, so a bare command never reaches production.
 */
export function deployTarget<T extends KitEnvironment>(args: readonly string[], supported: readonly T[]): T | null {
  const first = args[0] ?? "";
  return (supported as readonly string[]).includes(first) ? (first as T) : null;
}
