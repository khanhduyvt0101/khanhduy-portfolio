/**
 * Cloudflare Workers driver of the rollout: the wrangler calls for versions and traffic splits. With `dryRun`
 * nothing reaches Cloudflare: each command is printed and a placeholder result is returned. Commands and flags
 * follow wrangler 4; check its current docs when upgrading.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RolloutDriver } from "./rollout.ts";
import { sessionPrints } from "./secret-session.ts";
import {
  committedSpec,
  describeSecrets,
  formatPrints,
  type LiveSecrets,
  parsePrints,
  planSecrets,
  SECRET_PRINTS_VAR,
  type SecretPlan,
  secretsFile,
  secretsProblem,
  specName,
  type WorkerSecrets,
} from "./worker-secrets.ts";

export interface Cf {
  dryRun: boolean;
}
export interface Worker {
  /** Directory wrangler runs in. */
  cwd: string;
  /** Wrangler config file (relative to `cwd`) that deploys this Worker to production. */
  config: string;
  name: string;
  /** Optional alternative asset directory for the uploaded artifact (e.g. the immutable-asset bridge). */
  assets?: string;
  /** Upload the already built `main` as is (`--no-bundle`): for a bundle whose debug ids and source maps are set. */
  noBundle?: boolean;
  /** Environment section of the wrangler config to use (`--env`), for a config that keeps production under `env`. */
  wranglerEnv?: string;
  /** Deploy-time vars (`--var KEY:VALUE`) for upload and first deploy; values are masked in printed commands. */
  vars?: Record<string, string>;
  /**
   * Vault values that go with the uploaded version (`./worker-secrets.ts`). Unset = its committed
   * `worker-secrets.<name>.json` in `cwd`, when there is one.
   */
  secrets?: WorkerSecrets;
}

/** `--env <section>` when the Worker's config keeps production in an environment section. */
const envFlags = (worker: Worker) => (worker.wranglerEnv ? ["--env", worker.wranglerEnv] : []);
/** `--var KEY:VALUE` per deploy-time var of the Worker. */
const varFlags = (worker: Worker) => Object.entries(worker.vars ?? {}).flatMap(([k, v]) => ["--var", `${k}:${v}`]);
/** Extra wrangler flags of a Worker for upload and deploy. */
const bundleFlags = (worker: Worker) => [
  ...envFlags(worker),
  ...varFlags(worker),
  ...(worker.assets ? ["--assets", worker.assets] : []),
  ...(worker.noBundle ? ["--no-bundle"] : []),
];
/** Command line for printing: the value of every `--var KEY:VALUE` becomes `KEY:***` (vars may hold keys). */
const shown = (args: string[]) =>
  args.map((a, i) => (args[i - 1] === "--var" ? `${a.slice(0, a.indexOf(":") + 1)}***` : a)).join(" ");

/** Runs `bunx wrangler <args>`; throws with the output tail on failure unless `allowFailure`. */
export function wrangler(
  cf: Cf,
  worker: Pick<Worker, "cwd">,
  args: string[],
  options: { allowFailure?: boolean; env?: Record<string, string> } = {},
): { ok: boolean; stdout: string; stderr: string } {
  if (cf.dryRun) {
    console.log(`  [dry-run] wrangler ${shown(args)}`);
    return { ok: true, stdout: "", stderr: "" };
  }
  const child = spawnSync("bunx", ["wrangler", ...args], {
    cwd: worker.cwd,
    env: { ...process.env, ...options.env },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return checked({ ok: child.status === 0, stdout: child.stdout ?? "", stderr: child.stderr ?? "" }, args, options);
}

type WranglerResult = { ok: boolean; stdout: string; stderr: string };
function checked(result: WranglerResult, args: string[], options: { allowFailure?: boolean }): WranglerResult {
  if (!result.ok && !options.allowFailure) {
    const tail = (result.stdout + result.stderr).trim().split("\n").slice(-30).join("\n");
    throw new Error(`wrangler ${shown(args)} failed\n${tail}`);
  }
  return result;
}

/**
 * `wrangler` without blocking the event loop: the same command, result and errors, as a child process the caller
 * awaits. Timers, fetches and other units' calls go on while it runs.
 */
export function wranglerAsync(
  cf: Cf,
  worker: Pick<Worker, "cwd">,
  args: string[],
  options: { allowFailure?: boolean; env?: Record<string, string> } = {},
): Promise<WranglerResult> {
  if (cf.dryRun) {
    console.log(`  [dry-run] wrangler ${shown(args)}`);
    return Promise.resolve({ ok: true, stdout: "", stderr: "" });
  }
  return new Promise((resolve, reject) => {
    const child = spawn("bunx", ["wrangler", ...args], {
      cwd: worker.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => resolve({ ok: false, stdout: "", stderr: String(error) }));
    child.on("close", (code) => {
      const result = {
        ok: code === 0,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      };
      try {
        resolve(checked(result, args, options));
      } catch (error) {
        reject(error);
      }
    });
  });
}

/** First JSON value in wrangler output (it may print banners or warnings around it). */
export function parseJson<T>(text: string): T | null {
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  try {
    return JSON.parse(text.slice(start)) as T;
  } catch {
    return null;
  }
}

const statusArgs = (worker: Worker) => ["deployments", "status", "--name", worker.name, "--json"];
function parseStatus(out: { ok: boolean; stdout: string }): { id: string; percentage: number }[] {
  const status = out.ok ? parseJson<{ versions?: { version_id?: string; percentage?: number }[] }>(out.stdout) : null;
  return (status?.versions ?? []).flatMap((v) =>
    v.version_id ? [{ id: v.version_id, percentage: v.percentage ?? 0 }] : [],
  );
}

/** Version ids serving a Worker now with their traffic share, newest first; empty when it does not exist yet. */
export function liveVersions(cf: Cf, worker: Worker): { id: string; percentage: number }[] {
  if (cf.dryRun) return [{ id: "<current-version>", percentage: 100 }];
  return parseStatus(wrangler(cf, worker, statusArgs(worker), { allowFailure: true }));
}

type VersionInfo = { id: string; number?: number; annotations?: Record<string, string> };
type VersionView = { resources?: { script?: { etag?: string } } };

/**
 * The uploaded version whose code and assets version `id` runs. A secret write makes a new version (annotation
 * `workers/triggered_by: secret`) of the same script and assets that no release uploaded, so state a release keeps per
 * uploaded version (e.g. a retained asset artifact) is found under this id. Cloudflare accepts a secret write only
 * while the newest version is the deployed one, so the version before a secret version is its source; it must have
 * the same script etag. Returns `id` itself for an uploaded version.
 */
export function sourceVersion(cf: Cf, worker: Pick<Worker, "cwd" | "name">, id: string): string {
  if (cf.dryRun) return id;
  const list = parseJson<VersionInfo[]>(
    wrangler(cf, worker, ["versions", "list", "--name", worker.name, "--json"]).stdout,
  );
  const versions = [...(list ?? [])].sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
  let at = versions.findIndex((v) => v.id === id);
  while (at > 0 && versions[at]?.annotations?.["workers/triggered_by"] === "secret") at--;
  const source = versions[at]?.id;
  if (!source || source === id) return id;
  const etag = (v: string) =>
    parseJson<VersionView>(wrangler(cf, worker, ["versions", "view", v, "--name", worker.name, "--json"]).stdout)
      ?.resources?.script?.etag;
  const own = etag(id);
  if (!own || own !== etag(source)) throw new Error(`${worker.name} ${id}: script differs from its source ${source}`);
  return source;
}

type SecretBindings = { resources?: { bindings?: { type?: string; name?: string; text?: string }[] } };

const secretNames = (view: SecretBindings | null) =>
  (view?.resources?.bindings ?? []).flatMap((b) => (b.type === "secret_text" && b.name ? [b.name] : []));

/**
 * Prints of the live values of `names`, or why there are none. A dev session has the secrets of the latest upload, so
 * it is asked only when that version is the one serving everything (not after a rolled-back release).
 */
async function sessionOf(cf: Cf, worker: Worker, live: string, names: string[]): Promise<Partial<LiveSecrets>> {
  try {
    const list = await wranglerAsync(cf, worker, ["versions", "list", "--name", worker.name, "--json"]);
    const versions = parseJson<{ id: string; number?: number }[]>(list.stdout) ?? [];
    const latest = versions.reduce<(typeof versions)[number] | undefined>(
      (best, v) => (!best || (v.number ?? 0) > (best.number ?? 0) ? v : best),
      undefined,
    );
    if (latest?.id !== live) return { sessionProblem: "the latest uploaded version is not the live one" };
    return { session: await sessionPrints(worker.name, names) };
  } catch (error) {
    return { sessionProblem: error instanceof Error ? error.message.split("\n")[0] : String(error) };
  }
}

/**
 * Secret names and prints of the version serving now; both empty for a Worker that was never deployed. Names of
 * `wanted` the version carries no print for are compared through a dev session.
 */
async function liveSecrets(cf: Cf, worker: Worker, wanted: string[]): Promise<LiveSecrets> {
  const status = await wranglerAsync(cf, worker, statusArgs(worker), { allowFailure: true });
  const id = parseStatus(status)[0]?.id;
  if (!id) {
    // 10007: the Worker does not exist. Any other failure is "unknown", never "has no secrets".
    if (status.ok || /\b10007\b|does not exist/.test(status.stdout + status.stderr)) return { names: [], prints: {} };
    throw new Error(`${worker.name}: live version not readable: ${wranglerErrorTail(status.stdout + status.stderr)}`);
  }
  const view = await wranglerAsync(cf, worker, ["versions", "view", id, "--name", worker.name, "--json"]);
  const detail = parseJson<SecretBindings>(view.stdout);
  const bindings = detail?.resources?.bindings;
  if (!bindings) throw new Error(`${worker.name}: bindings of live version ${id} not readable`);
  const names = secretNames(detail);
  const prints = parsePrints(bindings.find((b) => b.name === SECRET_PRINTS_VAR)?.text ?? "");
  const open = wanted.filter((name) => names.includes(name) && !prints[name]);
  return { names, prints, ...(open.length ? await sessionOf(cf, worker, id, open) : {}) };
}

/**
 * Compares the Worker's vault values with its live version and throws (names only) when the release must stop. The
 * upload does this too; call it first in a deploy script that builds or migrates before the upload, and to deploy a
 * Worker whose code did not change but whose secret did (`changed`, `added`). Null for a Worker without `secrets` and
 * without a committed spec.
 */
export async function checkWorkerSecrets(cf: Cf, worker: Worker): Promise<SecretPlan | null> {
  const secrets = worker.secrets ?? committedSpec(worker, cf.dryRun);
  if (!secrets) return null;
  if (cf.dryRun) {
    console.log(`  [dry-run] compare the secrets of ${worker.name} with its live version`);
    return planSecrets(worker.name, { ...secrets, required: [] }, { names: [], prints: {} });
  }
  const wanted = Object.keys(secrets.values).filter((name) => secrets.values[name] && !(name in (secrets.hold ?? {})));
  const plan = planSecrets(worker.name, secrets, await liveSecrets(cf, worker, wanted));
  const problem = secretsProblem(worker.name, plan);
  if (problem) throw new Error(problem);
  return plan;
}

/** Runs one upload or deploy with the Worker's secrets as `--secrets-file`; the file is gone afterwards. */
async function withSecrets<T>(
  cf: Cf,
  worker: Worker,
  use: (worker: Worker, flags: string[]) => Promise<T>,
): Promise<T> {
  const plan = await checkWorkerSecrets(cf, worker);
  if (!plan) return use(worker, []);
  if (!cf.dryRun) console.log(`  ${describeSecrets(worker.name, plan)}`);
  const printed = { ...worker, vars: { ...worker.vars, [SECRET_PRINTS_VAR]: formatPrints(plan.prints) } };
  if (cf.dryRun) return use(printed, ["--secrets-file", "<secrets>"]);
  const file = secretsFile(plan.send);
  try {
    return await use(printed, ["--secrets-file", file.path]);
  } finally {
    file.remove();
  }
}

/**
 * Warns about a Worker that holds secrets no release compares with the vault: such a Worker can go on with an outdated
 * key for weeks. Reads the uploaded version (it inherits the names); never fails a release.
 */
async function warnUncompared(cf: Cf, worker: Worker, version: string): Promise<void> {
  if (cf.dryRun || worker.secrets || committedSpec(worker, true)) return;
  const view = await wranglerAsync(cf, worker, ["versions", "view", version, "--name", worker.name, "--json"], {
    allowFailure: true,
  });
  const names = view.ok ? secretNames(parseJson<SecretBindings>(view.stdout)) : [];
  if (names.length)
    console.warn(
      `  ${worker.name}: no release compares its secrets with the vault: ${names.join(", ")}. An outdated one would ` +
        `stay unnoticed: commit ${specName(worker.name)} next to its config (rollout README "Worker secrets").`,
    );
}

/** `wrangler versions upload` arguments of a release. */
const uploadArgs = (worker: Worker, release: string) => [
  "versions",
  "upload",
  "-c",
  worker.config,
  ...bundleFlags(worker),
  "--tag",
  release,
  "--message",
  `release ${release}`,
];

/** Version id from wrangler's output file of `versions upload` (removed after reading). */
function uploadedVersion(report: string, worker: Worker): string {
  const lines = existsSync(report) ? readFileSync(report, "utf8").trim().split("\n") : [];
  rmSync(report, { force: true });
  for (const line of lines) {
    const entry = parseJson<{ type?: string; version_id?: string }>(line);
    if (entry?.type === "version-upload" && entry.version_id) return entry.version_id;
  }
  throw new Error(`wrangler versions upload did not report a version id for ${worker.name}`);
}

/** The blocking calls cannot compare secrets: refuse rather than ship config without its key. */
const refuseSecrets = (worker: Worker, call: string) => {
  if (worker.secrets || committedSpec(worker, true)) throw new Error(`${worker.name}: secrets need ${call}`);
};

/** Uploads a new version without sending traffic to it. Returns its id. */
export function uploadVersion(cf: Cf, worker: Worker, release: string): string {
  refuseSecrets(worker, "uploadVersionAsync");
  const report = join(tmpdir(), `wrangler-output-${crypto.randomUUID()}.ndjson`);
  wrangler(cf, worker, uploadArgs(worker, release), { env: { WRANGLER_OUTPUT_FILE_PATH: report } });
  return cf.dryRun ? "<new-version>" : uploadedVersion(report, worker);
}

/**
 * Cloudflare answers `versions deploy` with code 100146 ("The requested Worker version could not be found") for a
 * while after `versions upload` returned that version: the deploy endpoint sees it later (eventual consistency).
 * Such a refusal is asked again after these pauses (about 2 min in all; 21 s was too short for a real release, which
 * then rolled back); any other refusal returns at once.
 */
export const VERSION_NOT_VISIBLE = /\bcode:\s*100146\b/;
export const SPLIT_RETRY_DELAYS_MS = [3_000, 6_000, 12_000, 20_000, 30_000, 30_000, 30_000];

/** Terminal colour codes: wrangler may colour `[ERROR]`, which hid the error line from `wranglerErrorTail`. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/** Blocking pause (the wrangler calls are synchronous too). */
const pauseSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Last lines of wrangler output that say why a command failed (the `[ERROR]` block when there is one). */
export function wranglerErrorTail(output: string, lines = 6): string {
  const all = output
    .replace(ANSI, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("If you think this is a bug"));
  const start = all.findIndex((line) => line.includes("[ERROR]"));
  // no error block: the last lines say why (the first ones are wrangler's banner)
  return (start >= 0 ? all.slice(start, start + lines) : all.slice(-lines)).join(" ").slice(0, 600);
}

/**
 * Sets the traffic split and says why when it was refused. A version not visible yet (code 100146) is retried with
 * the `delaysMs` pauses (default `SPLIT_RETRY_DELAYS_MS`).
 */
type SplitRetry = { delaysMs?: number[]; log?: (line: string) => void };
type SplitOutcome = { ok: boolean; detail: string; attempts: number };

const splitArgs = (worker: Worker, split: { id: string; percentage: number }[], message: string) => [
  "versions",
  "deploy",
  ...split.filter((s) => s.percentage > 0).map((s) => `${s.id}@${s.percentage}%`),
  "-c",
  worker.config,
  ...envFlags(worker),
  "-y",
  "--message",
  message,
];

/** One answer of `versions deploy`: the final outcome, or the pause before asking again (code 100146). */
function splitAnswer(
  out: { ok: boolean; stdout: string; stderr: string },
  attempt: number,
  worker: Worker,
  retry: SplitRetry,
): { done: SplitOutcome } | { delay: number } {
  if (out.ok) return { done: { ok: true, detail: "", attempts: attempt } };
  const log = retry.log ?? ((line: string) => console.error(line));
  const output = `${out.stdout}\n${out.stderr}`;
  const detail = wranglerErrorTail(output) || "wrangler exited non-zero without output";
  const delay = (retry.delaysMs ?? SPLIT_RETRY_DELAYS_MS)[attempt - 1];
  if (delay === undefined || !VERSION_NOT_VISIBLE.test(output)) {
    log(`  ${worker.name}: wrangler versions deploy refused (attempt ${attempt}): ${detail}`);
    return { done: { ok: false, detail, attempts: attempt } };
  }
  log(`  ${worker.name}: version not visible to the deploy API yet (code 100146), retry in ${delay / 1000} s`);
  return { delay };
}

export function trySplit(
  cf: Cf,
  worker: Worker,
  split: { id: string; percentage: number }[],
  message: string,
  retry: SplitRetry & { sleep?: (ms: number) => void } = {},
): SplitOutcome {
  const args = splitArgs(worker, split, message);
  for (let attempt = 1; ; attempt++) {
    const answer = splitAnswer(wrangler(cf, worker, args, { allowFailure: true }), attempt, worker, retry);
    if ("done" in answer) return answer.done;
    (retry.sleep ?? pauseSync)(answer.delay);
  }
}

/** Sets the traffic split, e.g. `[{ id: next, percentage: 10 }, { id: previous, percentage: 90 }]`. */
export function splitTraffic(
  cf: Cf,
  worker: Worker,
  split: { id: string; percentage: number }[],
  message: string,
  allowFailure = false,
): boolean {
  const result = trySplit(cf, worker, split, message);
  if (!result.ok && !allowFailure)
    throw new Error(`wrangler versions deploy failed for ${worker.name}: ${result.detail}`);
  return result.ok;
}

/** First deploy of a Worker (no previous version to split with): everything at once. */
const deployArgs = (worker: Worker, release: string) => [
  "deploy",
  "-c",
  worker.config,
  ...bundleFlags(worker),
  "--message",
  `release ${release}`,
];
export function deployAll(cf: Cf, worker: Worker, release: string): void {
  refuseSecrets(worker, "deployAllAsync");
  wrangler(cf, worker, deployArgs(worker, release));
}

/**
 * Applies the config's routes, custom domains and cron triggers to the Worker. They belong to the Worker, not to a
 * version, and `versions upload` / `versions deploy` never send them: without this a route or schedule added after
 * the first deploy (or a Worker that first existed as a secrets-only placeholder) never goes live.
 */
const triggerArgs = (worker: Worker) => ["triggers", "deploy", "-c", worker.config, ...envFlags(worker)];
export function applyTriggers(cf: Cf, worker: Worker): void {
  wrangler(cf, worker, triggerArgs(worker));
}

/**
 * The rollout driver for one Worker. `afterRoutes` runs once the config's routes are in place: after a first deploy
 * and after each upload (e.g. wait for a new custom domain's DNS record before the health check).
 * Every wrangler call of the driver runs as a child process WITHOUT blocking the event loop (the `*Async` calls):
 * units of `rolloutParallel` really upload and split at the same time, and other work of the release (source map
 * uploads, health polls of the other units) goes on meanwhile.
 */
export function workersDriver(
  cf: Cf,
  worker: Worker,
  release: string,
  afterRoutes?: () => Promise<void>,
): RolloutDriver {
  return {
    current: async () => (await liveVersionsAsync(cf, worker))[0]?.id,
    upload: async () => {
      const id = await uploadVersionAsync(cf, worker, release);
      await Promise.all([applyTriggersAsync(cf, worker), warnUncompared(cf, worker, id)]);
      if (!cf.dryRun) await afterRoutes?.();
      return id;
    },
    split: (parts, message) => trySplitAsync(cf, worker, parts, message),
    deployAll: async () => {
      await deployAllAsync(cf, worker, release);
      if (!cf.dryRun) await afterRoutes?.();
    },
  };
}

// ---- the same calls without blocking the event loop (used by `workersDriver`)

export async function liveVersionsAsync(cf: Cf, worker: Worker): Promise<{ id: string; percentage: number }[]> {
  if (cf.dryRun) return [{ id: "<current-version>", percentage: 100 }];
  return parseStatus(await wranglerAsync(cf, worker, statusArgs(worker), { allowFailure: true }));
}

export async function uploadVersionAsync(cf: Cf, worker: Worker, release: string): Promise<string> {
  const report = join(tmpdir(), `wrangler-output-${crypto.randomUUID()}.ndjson`);
  await withSecrets(cf, worker, (w, flags) =>
    wranglerAsync(cf, w, [...uploadArgs(w, release), ...flags], { env: { WRANGLER_OUTPUT_FILE_PATH: report } }),
  );
  return cf.dryRun ? "<new-version>" : uploadedVersion(report, worker);
}

export async function trySplitAsync(
  cf: Cf,
  worker: Worker,
  split: { id: string; percentage: number }[],
  message: string,
  retry: SplitRetry & { sleep?: (ms: number) => Promise<void> } = {},
): Promise<SplitOutcome> {
  const args = splitArgs(worker, split, message);
  const sleep = retry.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    const answer = splitAnswer(await wranglerAsync(cf, worker, args, { allowFailure: true }), attempt, worker, retry);
    if ("done" in answer) return answer.done;
    await sleep(answer.delay);
  }
}

export async function deployAllAsync(cf: Cf, worker: Worker, release: string): Promise<void> {
  await withSecrets(cf, worker, (w, flags) => wranglerAsync(cf, w, [...deployArgs(w, release), ...flags]));
}

export async function applyTriggersAsync(cf: Cf, worker: Worker): Promise<void> {
  await wranglerAsync(cf, worker, triggerArgs(worker));
}
