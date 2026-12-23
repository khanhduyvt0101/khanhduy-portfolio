#!/usr/bin/env bun
/**
 * Gradual rollout of one Cloudflare Worker for a product's own deploy script:
 *   bun kit/core/rollout/cli.ts --worker <name> --env production --health <url>
 *     [--config <wrangler config, default wrangler.jsonc>] [--cwd <dir>] [--release <sha, default git HEAD>]
 *     [--stages 10,100] [--observe <seconds, 120>] [--max-errors <n, 3>] [--project <watch project>]
 *     [--service <watch service[,service]>] [--all-issues] [--no-bundle] [--wrangler-env <section>]
 *     [--var KEY:VALUE ...] [--secrets <spec.json>] [--credentials <url>] [--dry-run]
 *   --secrets: names and the commands that print their values (README "Worker secrets"): the vault values go with the
 *     version; changed names are logged, a missing or never compared one stops the release before the upload.
 *   --credentials: asked once at the first stage: do the paid provider keys work? No = rolled back (both modes).
 *   --wrangler-env: the config keeps production under `env.<section>` (passed as wrangler `--env`).
 *   --var: repeatable deploy-time var, passed to upload and first deploy; the dry run prints `KEY:***`.
 * It replaces the script's "deploy to 100%" call: upload a version, move traffic through the stages with health
 * (and watch errors when WATCH_URL + WATCH_READ_TOKEN are set) checked at each, then 100% or a rollback.
 * The error check counts events of this release on `--service` (the service name this Worker's telemetry sends;
 * without it every service of the project counts) whose issue no other release had in the last 7 days;
 * `--all-issues` counts pre-existing issues too.
 * Compose mode (one single-replica Docker Compose service; no canary, see README "Compose services"):
 *   bun kit/core/rollout/cli.ts --compose <file> [--compose <file> ...] --compose-service <svc> --image <ref>
 *     --image-var <VAR> --pins <dotenv file> --env production --health <url> [--env-file <file> ...]
 *     [--release <sha>] [--observe <s>] [--max-errors <n>] [--project <id>] [--service <name>] [--all-issues]
 *     [--docker <executable, default docker>] [--dry-run]
 *   Health must report the release only when --release is given. Stages are always 100.
 * Both modes: [--wait <seconds, 120>] for a new version to answer healthy.
 * Exit codes: 0 deployed, 1 usage or tool failure, 5 rolled back or unhealthy.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { assertPin } from "../gates/src/pin.ts";
import { workersDriver } from "./src/cloudflare.ts";
import { composeDriver, observeSwitched } from "./src/compose.ts";
import { checkHealth } from "./src/health.ts";
import { waitForIdentity } from "./src/identity.ts";
import { rollout } from "./src/rollout.ts";
import { errorsSince } from "./src/watch-errors.ts";
import { readSecretSpec } from "./src/worker-secrets.ts";

// a pinned dispatch (KIT_PIN) runs only as that Kit revision (exit 78 otherwise)
assertPin(import.meta.dir);
const argv = process.argv.slice(2);
const option = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? (i >= 0 ? argv[i + 1] : undefined);
};
/** Every value of a repeatable option. */
const options = (name: string) =>
  argv.flatMap((a, i) =>
    a === `--${name}` && argv[i + 1] !== undefined
      ? [argv[i + 1] as string]
      : a.startsWith(`--${name}=`)
        ? [a.slice(name.length + 3)]
        : [],
  );
const usage =
  "usage: bun kit/core/rollout/cli.ts --worker <name> --env production --health <url> [--config <file>] [--cwd <dir>] [--release <id>] [--stages 10,100] [--observe <s>] [--wait <s>] [--max-errors <n>] [--project <id>] [--service <name[,name]>] [--all-issues] [--no-bundle] [--wrangler-env <config section>] [--var KEY:VALUE ...] [--secrets <spec.json>] [--credentials <url>] [--dry-run]\n" +
  "   or: bun kit/core/rollout/cli.ts --compose <file> [--compose <file> ...] --compose-service <svc> --image <ref> --image-var <VAR> --pins <file> --env production --health <url> [--env-file <file> ...] [--release <id>] [--observe <s>] [--wait <s>] [--max-errors <n>] [--project <id>] [--service <name>] [--all-issues] [--docker <exe>] [--credentials <url>] [--dry-run]";

const composeFiles = options("compose");
const worker = option("worker");
const healthUrl = option("health");
const composeService = option("compose-service");
const image = option("image");
const imageVar = option("image-var");
const pins = option("pins");
if (composeFiles.length && (worker || !composeService || !image || !imageVar || !pins)) {
  console.error(`${usage}\n(compose mode needs --compose-service, --image, --image-var and --pins, and no --worker)`);
  process.exit(1);
}
if (composeFiles.length && (option("stages") ?? "100") !== "100") {
  console.error(`${usage}\n(a single-replica compose service has no canary: stages are 100 only)`);
  process.exit(1);
}
if ((!worker && !composeFiles.length) || !healthUrl || option("env") !== "production") {
  console.error(`${usage}\n(--env is required and only production rolls out gradually; previews deploy at once)`);
  process.exit(1);
}
const vars: Record<string, string> = {};
for (const [i, a] of argv.entries()) {
  const value = a === "--var" ? argv[i + 1] : a.startsWith("--var=") ? a.slice(6) : undefined;
  if (value === undefined && a !== "--var") continue;
  const at = value?.indexOf(":") ?? -1;
  if (!value || at < 1) {
    console.error(`${usage}\n(--var takes KEY:VALUE; a value without a "KEY:" prefix was given)`);
    process.exit(1);
  }
  vars[value.slice(0, at)] = value.slice(at + 1);
}
const dryRun = argv.includes("--dry-run");
const cwd = resolve(option("cwd") ?? ".");
const explicitRelease = option("release");
const release = explicitRelease ?? spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).stdout?.trim();
if (!release) {
  console.error("Cannot determine the release SHA; provide --release or deploy from a git checkout.");
  process.exit(1);
}
const project = option("project");
const scope = { service: option("service"), newIssuesOnly: !argv.includes("--all-issues") };
const errors = project ? { errors: (since: number) => errorsSince(project, release, since, fetch, scope) } : {};
const observeMs = Number(option("observe") ?? 120) * 1000;
const waitMs = Number(option("wait") ?? 120) * 1000;
const maxErrors = Number(option("max-errors") ?? 3);
const credentialsUrl = option("credentials");

if (composeFiles.length && composeService && image && imageVar && pins) {
  try {
    const health = () => checkHealth(healthUrl, explicitRelease ? { release } : {});
    const result = await rollout({
      name: composeService,
      release,
      driver: composeDriver(
        { dryRun, docker: option("docker") },
        { files: composeFiles, envFiles: options("env-file"), service: composeService, imageVar, pins, image },
      ),
      health,
      ...(credentialsUrl ? { credentials: () => checkHealth(credentialsUrl, explicitRelease ? { release } : {}) } : {}),
      promoted: observeSwitched({ health, ...errors, observeMs, waitMs, maxErrors }),
      stages: [100],
      waitMs,
      maxErrors,
      dryRun,
    });
    console.log(`${composeService}: ${result.outcome} (${result.detail})`);
    process.exit(result.outcome === "deployed" ? 0 : 5);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

const specFile = option("secrets");
let secrets: ReturnType<typeof readSecretSpec> | undefined;
try {
  // a dry run prints the plan on any machine: the vault is not asked
  if (specFile) secrets = dryRun ? { values: {} } : readSecretSpec(resolve(specFile));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
const target = {
  cwd,
  config: option("config") ?? "wrangler.jsonc",
  name: worker as string,
  noBundle: argv.includes("--no-bundle"),
  wranglerEnv: option("wrangler-env"),
  vars,
  ...(secrets ? { secrets } : {}),
};

try {
  const result = await rollout({
    name: target.name,
    release,
    driver: workersDriver({ dryRun }, target, release),
    health: (version) => checkHealth(healthUrl, { version, worker: target.name, release }),
    ...(credentialsUrl
      ? { credentials: (version) => checkHealth(credentialsUrl, { version, worker: target.name, release }) }
      : {}),
    promoted: () => waitForIdentity(healthUrl, { expected: { release }, timeoutMs: 60_000 }),
    ...errors,
    stages: (option("stages") ?? "10,100").split(",").map(Number),
    observeMs,
    waitMs,
    maxErrors,
    dryRun,
  });
  console.log(`${target.name}: ${result.outcome} (${result.detail})`);
  process.exit(result.outcome === "deployed" ? 0 : 5);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
