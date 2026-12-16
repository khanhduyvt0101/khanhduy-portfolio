import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { tryReadJson, writeText } from "./fsx.ts";
import { isSecureUrl, licenceOriginProblem, urlOf } from "./licence-trust.ts";
import { KitError } from "./result.ts";

/**
 * Licence extension point, off unless configured: `license` in a kit checkout's `kit.json`, copied to `kit.license`
 * of `.kit/manifest.json` in every repo created from that kit. Without it nothing here runs, prints or writes.
 * All wording (notice, URLs) comes from the configuration; the kit holds none.
 */
export interface LicenseConfig {
  /** POST endpoint taking `{ key }` (+ `organization_id` when set): 200 = valid (JSON object), 404 = not valid. */
  validateUrl: string;
  /** Sent as `organization_id` when set (a provider that serves many sellers); unset = the request is `{ key }`. */
  organizationId?: string;
  /** Printed when the check fails and written into the notice blocks (`kit license notice`). */
  notice: string;
  purchaseUrl: string;
  /** One line appended to the managed `rules` block of a repo's AGENTS.md; `{order}` = `.kit/license.json` order. */
  productNotice?: string;
  /** `.kit/license.json` field -> dotted path in the validate response that must equal it. Default `order: order_id`. */
  match?: Record<string, string>;
  /**
   * A 200 is valid only when the value at dotted `path` of the answer is one of `values` (booleans and numbers
   * compared as text, e.g. `{ path: "valid", values: ["true"] }` or `{ path: "status", values: ["granted"] }`);
   * anything else is "not valid", like a 404. Unset: every 200 is valid.
   */
  valid?: { path: string; values: string[] };
}

export const LICENSE_KEY_ENV = "KIT_LICENSE_KEY";
export const LICENSE_FILE = ".kit/license.json";
const HOUR = 3600 * 1000;
/** A good answer is used without asking for 24 h, so a refunded or revoked key stops working within a day. */
const FRESH_MS = 24 * HOUR;
/** Any command run online re-asks in the background once the good answer is this old. */
const REFRESH_MS = HOUR;
/** Server unreachable (network error, timeout, other status): the last good answer counts this long. */
const OFFLINE_MS = 30 * 24 * HOUR;
const TIMEOUT_MS = 10_000;
const BACKGROUND_TIMEOUT_MS = 3_000;
/** Statuses that say the key is not valid (unknown, revoked, refunded): the cached good answer ends at once. */
const REFUSED = new Set([403, 404, 410]);

export type LicenseState =
  | "not-required"
  | "valid"
  | "no-key"
  | "invalid"
  | "other-order"
  | "unreachable"
  | "untrusted";

/** Exit codes of a failed check (`kit license check`, and `kit init` / `kit update` when they refuse). */
export const LICENSE_EXIT: Record<Exclude<LicenseState, "not-required" | "valid">, number> = {
  "no-key": 10,
  invalid: 11,
  "other-order": 12,
  unreachable: 13,
  untrusted: 14,
};

export interface LicenseResult {
  state: LicenseState;
  reason: string;
  /** `server`: asked now; `cache`: a good answer under 24 h old; `stale-cache`: server unreachable, under 30 days. */
  source?: "server" | "cache" | "stale-cache";
  checkedAt?: string;
  order?: string;
}

/** Replaced in tests: no real network, no real clock. */
export const licenseDeps = {
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
  now: (): number => Date.now(),
};

const isUrl = (value: unknown): boolean => {
  if (typeof value !== "string") return false;
  try {
    return /^https?:$/.test(new URL(value).protocol);
  } catch {
    return false;
  }
};
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export function licenseConfigProblems(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return ["license must be an object"];
  const c = value as Record<string, unknown>;
  const problems: string[] = [];
  const validate = urlOf(c.validateUrl);
  if (!validate || !isSecureUrl(validate))
    problems.push("license.validateUrl must be an https URL (plain http only on a loopback address)");
  if (c.organizationId !== undefined && !text(c.organizationId))
    problems.push("license.organizationId must be a non-empty string when set");
  if (!text(c.notice)) problems.push("license.notice must be a non-empty string");
  if (!isUrl(c.purchaseUrl)) problems.push("license.purchaseUrl must be an http(s) URL");
  if (c.productNotice !== undefined && !text(c.productNotice))
    problems.push("license.productNotice must be a non-empty string");
  const match = c.match;
  if (
    match !== undefined &&
    (typeof match !== "object" || match === null || Object.values(match).some((path) => !text(path)))
  )
    problems.push("license.match must map licence-file fields to response paths");
  const valid = c.valid as { path?: unknown; values?: unknown } | undefined;
  if (
    valid !== undefined &&
    (typeof valid !== "object" ||
      valid === null ||
      !text(valid.path) ||
      !Array.isArray(valid.values) ||
      valid.values.length === 0 ||
      valid.values.some((value) => typeof value !== "string"))
  )
    problems.push("license.valid must be { path, values: [text, ...] }");
  return problems;
}

function validated(value: unknown, where: string): LicenseConfig | null {
  if (value === undefined || value === null) return null;
  const problems = licenseConfigProblems(value);
  if (problems.length) throw new KitError(`${where}: ${problems[0]}`, 1, { problems });
  return value as LicenseConfig;
}

/** `license` of a kit checkout's `kit.json`, or null (the default: no licence required). */
export function kitLicense(kitRoot: string): LicenseConfig | null {
  return validated(tryReadJson<{ license?: unknown }>(join(kitRoot, "kit.json"))?.license, "kit.json");
}

/** The licence configuration that applies to `root`: its manifest's `kit.license`, else its own `kit.json`. */
export function licenseFor(root: string): LicenseConfig | null {
  const manifest = tryReadJson<{ kit?: { license?: unknown } }>(join(root, ".kit", "manifest.json"));
  return validated(manifest?.kit?.license, ".kit/manifest.json kit.license") ?? kitLicense(root);
}

/** The line a configured kit adds to the managed `rules` block of AGENTS.md, when the repo holds a licence file. */
export function licenseRuleLines(root: string, config: LicenseConfig | null | undefined): string[] {
  const order = tryReadJson<{ order?: unknown }>(join(root, LICENSE_FILE))?.order;
  if (!config?.productNotice || (typeof order !== "string" && typeof order !== "number")) return [];
  return [config.productNotice.replaceAll("{order}", String(order))];
}

interface CacheEntry {
  checkedAt: string;
  fields: Record<string, string>;
}
type Cache = { entries: Record<string, CacheEntry> };

const cacheFile = (env: NodeJS.ProcessEnv): string =>
  env.KIT_LICENSE_CACHE || join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "kit", "license.json");

function pick(value: unknown, path: string, booleans = false): string | undefined {
  let current = value;
  for (const key of path.split(".")) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  if (booleans && typeof current === "boolean") return String(current);
  return typeof current === "string" || typeof current === "number" ? String(current) : undefined;
}

type Outcome =
  | { kind: "valid"; entry: CacheEntry }
  | { kind: "invalid"; reason: string }
  | { kind: "unreachable"; problem: string };

interface Ask {
  config: LicenseConfig;
  key: string;
  file: string;
  id: string;
  match: Record<string, string>;
}

function prepare(config: LicenseConfig, env: NodeJS.ProcessEnv): Ask | null {
  const key = env[LICENSE_KEY_ENV]?.trim();
  if (!key) return null;
  const id = createHash("sha256")
    .update(`${config.validateUrl}\n${config.organizationId ?? ""}\n${key}`)
    .digest("hex");
  return { config, key, file: cacheFile(env), id, match: config.match ?? { order: "order_id" } };
}

const readCache = (file: string): Cache => {
  const cache = tryReadJson<Cache>(file);
  return cache && typeof cache.entries === "object" && cache.entries !== null ? cache : { entries: {} };
};
const ageOf = (entry: CacheEntry | undefined): number =>
  entry ? licenseDeps.now() - Date.parse(entry.checkedAt) : Number.POSITIVE_INFINITY;

async function askServer({ config, key, match }: Ask, timeoutMs: number): Promise<Outcome> {
  const untrusted = licenceOriginProblem(config.validateUrl);
  if (untrusted) return { kind: "unreachable", problem: "licence server not trusted" };
  try {
    const response = await licenseDeps.fetch(config.validateUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(
        config.organizationId === undefined ? { key } : { key, organization_id: config.organizationId },
      ),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
    });
    if (REFUSED.has(response.status))
      return {
        kind: "invalid",
        reason: `the licence key is not valid (the licence server answered ${response.status})`,
      };
    if (response.status !== 200) return { kind: "unreachable", problem: `HTTP ${response.status}` };
    const body: unknown = await response.json();
    const said = config.valid ? pick(body, config.valid.path, true) : undefined;
    if (config.valid && (said === undefined || !config.valid.values.includes(said)))
      return {
        kind: "invalid",
        reason: `the licence key is not valid (the licence server answered ${config.valid.path}: ${said ?? "nothing"})`,
      };
    const fields: Record<string, string> = {};
    for (const path of Object.values(match)) {
      const value = pick(body, path);
      if (value !== undefined) fields[path] = value;
    }
    return { kind: "valid", entry: { checkedAt: new Date(licenseDeps.now()).toISOString(), fields } };
  } catch (error) {
    const problem = (error as { code?: string }).code ?? (error instanceof Error ? error.name : "network error");
    return { kind: "unreachable", problem };
  }
}

/** One request per key per process; its answer is written to the cache (re-read, so other keys' entries stay). */
const inflight = new Map<string, Promise<Outcome>>();
function revalidate(ask: Ask, timeoutMs: number): Promise<Outcome> {
  const running = inflight.get(ask.id);
  if (running) return running;
  const asked = askServer(ask, timeoutMs).then((outcome) => {
    const cache = readCache(ask.file);
    if (outcome.kind === "valid") cache.entries = { ...cache.entries, [ask.id]: outcome.entry };
    else if (outcome.kind === "invalid" && cache.entries[ask.id]) delete cache.entries[ask.id];
    else return outcome;
    writeText(ask.file, `${JSON.stringify(cache, null, 2)}\n`);
    return outcome;
  });
  const tracked = asked.finally(() => inflight.delete(ask.id));
  inflight.set(ask.id, tracked);
  return tracked;
}

/**
 * Re-asks the server in the background when a cached good answer for this key is over an hour old (any command,
 * never with `--offline`); a valid answer renews the cache, a refusal ends it, an unreachable server changes
 * nothing. It never throws, prints or blocks the command; `settleLicenseRefresh` waits for it before exit.
 */
export function refreshLicense(
  config: LicenseConfig | null,
  options: { offline?: boolean; env?: NodeJS.ProcessEnv } = {},
): void {
  try {
    if (!config || options.offline || licenceOriginProblem(config.validateUrl)) return;
    const ask = prepare(config, options.env ?? process.env);
    if (!ask) return;
    const cached = readCache(ask.file).entries[ask.id];
    if (!cached || ageOf(cached) < REFRESH_MS) return;
    void revalidate(ask, BACKGROUND_TIMEOUT_MS).catch(() => undefined);
  } catch {
    // A broken cache file or configuration is the foreground check's business, never a background failure.
  }
}

/** Waits (at most `maxMs`) for background re-validations, so a short command still records their answer. */
export async function settleLicenseRefresh(maxMs = BACKGROUND_TIMEOUT_MS + 500): Promise<void> {
  if (inflight.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...inflight.values()]),
    new Promise((done) => {
      timer = setTimeout(done, maxMs);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Checks the licence of `root`. The key comes from env `KIT_LICENSE_KEY`; the request carries the key (and the
 * organization id when configured) and nothing else. A good answer is kept 24 h (as a hash of the key plus the
 * compared fields, never the key or the response) and re-asked in the background after an hour; a refusal (403,
 * 404, 410 or a 200 that says not valid) drops it at once. Only when the server cannot be reached does the last
 * good answer count for 30 days.
 */
export async function checkLicense(
  root: string,
  config: LicenseConfig | null,
  options: { offline?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<LicenseResult> {
  if (!config) return { state: "not-required", reason: "no licence required" };
  // Before the key is even read: a licence server named only by the project gets nothing (licence-trust.ts).
  const untrusted = licenceOriginProblem(config.validateUrl);
  if (untrusted) return { state: "untrusted", reason: untrusted };
  const env = options.env ?? process.env;
  const ask = prepare(config, env);
  if (!ask) return { state: "no-key", reason: `no licence key: ${LICENSE_KEY_ENV} is not set` };
  const { match } = ask;
  const cached = readCache(ask.file).entries[ask.id];
  const age = ageOf(cached);

  let entry: CacheEntry | undefined = age < FRESH_MS ? cached : undefined;
  let source: LicenseResult["source"] = "cache";
  if (entry) refreshLicense(config, { offline: options.offline, env });
  else {
    let problem = "--offline";
    if (!options.offline) {
      const outcome = await revalidate(ask, TIMEOUT_MS);
      if (outcome.kind === "invalid") return { state: "invalid", reason: outcome.reason };
      if (outcome.kind === "valid") {
        entry = outcome.entry;
        source = "server";
      } else problem = outcome.problem;
    }
    if (!entry && cached && age < OFFLINE_MS) {
      entry = cached;
      source = "stale-cache";
    }
    if (!entry)
      return {
        state: "unreachable",
        reason: `cannot reach the licence server (${problem}) and no good check from the last 30 days is cached`,
      };
  }

  const licenseFile = tryReadJson<Record<string, unknown>>(join(root, LICENSE_FILE));
  for (const [field, path] of Object.entries(match)) {
    const mine = pick(licenseFile, field);
    const theirs = entry.fields[path];
    if (mine !== undefined && theirs !== undefined && mine !== theirs)
      return {
        state: "other-order",
        reason: `${LICENSE_FILE} belongs to another ${field} (${mine}) than this licence key (${theirs})`,
        source,
        checkedAt: entry.checkedAt,
      };
  }
  const order = entry.fields[match.order ?? ""] ?? pick(licenseFile, "order");
  return {
    state: "valid",
    reason: "",
    source,
    checkedAt: entry.checkedAt,
    ...(order === undefined ? {} : { order }),
  };
}

export const licenseOk = (result: LicenseResult): boolean =>
  result.state === "valid" || result.state === "not-required";

/** The text a failed check prints: why, then the configured notice. */
export const licenseFailure = (result: LicenseResult, config: LicenseConfig): string =>
  `licence check failed: ${result.reason}\n${config.notice}`;

/** `kit init` and `kit update`: refuse (with the configured notice) unless the licence of `root` checks out. */
export async function requireLicense(root: string, config: LicenseConfig | null, offline: boolean): Promise<void> {
  if (!config) return;
  const result = await checkLicense(root, config, { offline });
  if (licenseOk(result)) return;
  throw new KitError(
    licenseFailure(result, config),
    LICENSE_EXIT[result.state as keyof typeof LICENSE_EXIT],
    { license: { state: result.state, notice: config.notice, purchaseUrl: config.purchaseUrl } },
    ["kit license check --json"],
  );
}
