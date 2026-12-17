import { createHash, createHmac, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tryReadJson } from "./fsx.ts";
import { isSecureUrl, licenceOriginProblem, licenceTrustDeps, readUserFile, urlOf } from "./licence-trust.ts";
import { LICENSE_KEY_ENV } from "./license.ts";
import { KitError } from "./result.ts";

/**
 * Opt-in anonymous usage events of the kit CLI (`docs/standards/kit-telemetry.md`). Nothing is sent unless BOTH:
 *
 * - the kit configures it: `telemetry` in a kit checkout's `kit.json`, copied to `kit.telemetry` of the manifest of
 *   every repo made from it (the source kit configures none, so it never asks and never sends);
 * - the person said yes: the one question of `kit init` (default no) or `kit telemetry on`. The answer, a random
 *   install id and the address the person agreed to are kept in `~/.config/kit/telemetry.json` (0600, under the home
 *   directory only, like `licence.json`). Events go only to that agreed address, never to one a project file names
 *   later. `KIT_TELEMETRY=0` or `DO_NOT_TRACK=1` in the environment stops every send whatever the file says.
 *
 * What an event holds: its name (only those in `TELEMETRY_EVENTS`), the install id, kit name and version, OS family
 * and CPU architecture, and the listed properties of that event (codes and counts, each checked against a short
 * pattern; anything else is dropped). Never code, file paths, product names or ids, content, keys or tokens.
 * Licence link: only when the kit's question said so (`licenceLink: true`, shown in the wording the person agreed
 * to) and the address is a licence server this CLI trusts (`licence-trust.ts`), the event carries `licence_ref` =
 * HMAC-SHA256 keyed with the SHA-256 of the licence key over "kit-telemetry/v1": the seller matches it to an order
 * through the key hash it already stores; it reveals neither the key nor its hash.
 *
 * Wire contract: `POST <url>` JSON `{ schema: 1, event, install_id, props, sent_at, licence_ref? }`; any answer is
 * ignored, one try, 3 s at most, never blocks or fails a command.
 */
export interface TelemetryConfig {
  url: string;
  /** The question says the install is linked to the licence by a keyed hash, and events carry `licence_ref`. */
  licenceLink?: boolean;
}

/** The only events the CLI sends, each with the only properties it may carry (besides the common ones). */
export const TELEMETRY_EVENTS = {
  kit_telemetry_opted_in: [],
  kit_installed: ["kind", "platforms", "duration_s"],
  kit_install_failed: ["kind", "step", "error_code"],
  autopilot_first_run_completed: ["job", "result", "duration_s"],
  autopilot_first_run_failed: ["job", "step", "error_code"],
  kit_update_applied: ["from_version", "to_version", "conflicts", "duration_s"],
  kit_update_failed: ["from_version", "to_version", "step", "error_code"],
} as const;
export type TelemetryEvent = keyof typeof TELEMETRY_EVENTS;
type Value = string | number | boolean;

export const TELEMETRY_FILE = [".config", "kit", "telemetry.json"] as const;
const SCHEMA = 1;
const TIMEOUT_MS = 3000;
/** A property value: a short code, a version or a comma list of pack ids. Anything longer or freer is dropped. */
const CODE = /^[A-Za-z0-9_.+-]{1,40}$/;
const LIST = /^[a-z0-9-]{1,20}(,[a-z0-9-]{1,20}){0,11}$/;
const ENV_OFF = (env: NodeJS.ProcessEnv) =>
  ["0", "off", "false", "no"].includes((env.KIT_TELEMETRY ?? "").trim().toLowerCase()) ||
  ["1", "true", "yes"].includes((env.DO_NOT_TRACK ?? "").trim().toLowerCase());

/** Replaced in tests: no real network, a scratch home through `licenceTrustDeps.home`. */
export const telemetryDeps = {
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
  now: (): number => Date.now(),
  env: (): NodeJS.ProcessEnv => process.env,
};

export interface Consent {
  schema: 1;
  enabled: boolean;
  install_id: string;
  /** The address the person agreed to; events go only here. */
  url: string;
  /** The agreed wording included the licence link. */
  licence_link: boolean;
  decided_at: string;
  /** One-time events already sent (first autopilot run). */
  sent?: Partial<Record<TelemetryEvent, string>>;
}

export function telemetryConfigProblems(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return ["telemetry must be an object"];
  const c = value as Record<string, unknown>;
  const url = urlOf(c.url);
  const problems: string[] = [];
  if (!url || !isSecureUrl(url)) problems.push("telemetry.url must be an https URL (http only on a loopback address)");
  if (c.licenceLink !== undefined && typeof c.licenceLink !== "boolean")
    problems.push("telemetry.licenceLink must be true or false");
  return problems;
}

function validated(value: unknown, where: string): TelemetryConfig | null {
  if (value === undefined || value === null) return null;
  const problems = telemetryConfigProblems(value);
  if (problems.length) throw new KitError(`${where}: ${problems[0]}`, 1, { problems });
  return value as TelemetryConfig;
}

/** `telemetry` of a kit checkout's `kit.json`, or null (the default: the kit never asks). */
export function kitTelemetry(kitRoot: string): TelemetryConfig | null {
  return validated(tryReadJson<{ telemetry?: unknown }>(join(kitRoot, "kit.json"))?.telemetry, "kit.json");
}

/** The configuration that applies to `root`: its manifest's `kit.telemetry`, else its own `kit.json`. */
export function telemetryFor(root: string): TelemetryConfig | null {
  const manifest = tryReadJson<{ kit?: { telemetry?: unknown } }>(join(root, ".kit", "manifest.json"));
  return validated(manifest?.kit?.telemetry, ".kit/manifest.json kit.telemetry") ?? kitTelemetry(root);
}

/** The one question, word for word: what is sent, to whom, what never is, and how to change it. */
export function telemetryQuestion(config: TelemetryConfig): string {
  const origin = urlOf(config.url)?.origin ?? config.url;
  const link = config.licenceLink
    ? "Also a keyed hash of your licence key, so the seller can tell which order an install belongs to."
    : "Nothing links it to you or your licence.";
  return (
    `Send anonymous usage events to ${origin} to help fix the kit? Only: install finished or failed, first ` +
    "autopilot run, update applied or failed, each with the kit version, OS family, the failed step, a short error " +
    `code and a random install id. ${link} Never code, file paths, product names, content, keys or tokens. ` +
    "Default: no. Change it any time: kit telemetry on|off."
  );
}

export const telemetryFile = (home = licenceTrustDeps.home()): string => join(home, ...TELEMETRY_FILE);

/** The stored decision, or null when the person was never asked (or the file is not theirs alone). */
export function readConsent(home?: string): Consent | null {
  const { data } = readUserFile(telemetryFile(home));
  if (!data || data.schema !== SCHEMA || typeof data.install_id !== "string" || typeof data.url !== "string")
    return null;
  return data as unknown as Consent;
}

function writeConsent(consent: Consent, home?: string): void {
  const file = telemetryFile(home);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(consent, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

/** Records yes or no for `config`. Yes keeps an existing install id; the agreed wording and address are stored. */
export function decide(config: TelemetryConfig, enabled: boolean, home?: string): Consent {
  const before = readConsent(home);
  const consent: Consent = {
    schema: SCHEMA,
    enabled,
    install_id: before?.install_id ?? randomUUID(),
    url: config.url,
    licence_link: enabled && config.licenceLink === true,
    decided_at: new Date(telemetryDeps.now()).toISOString(),
    ...(before?.sent ? { sent: before.sent } : {}),
  };
  writeConsent(consent, home);
  return consent;
}

/** Off, whatever was decided: the environment says so. */
export const telemetryEnvOff = (): boolean => ENV_OFF(telemetryDeps.env());

const inflight = new Set<Promise<void>>();

/** `{ platform, arch }` of this machine: the OS family only, no release, host or user names. */
const machine = () => ({ os: process.platform, arch: process.arch });

/** Only the listed properties of `event`, each a number, boolean, short code or pack-id list. */
export function cleanProps(event: TelemetryEvent, props: Record<string, unknown>): Record<string, Value> {
  const out: Record<string, Value> = {};
  for (const key of TELEMETRY_EVENTS[event] as readonly string[]) {
    const value = props[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = Math.round(value * 100) / 100;
    else if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "string" && (CODE.test(value) || (key === "platforms" && LIST.test(value))))
      out[key] = value;
  }
  return out;
}

/** The licence link (see above), or undefined: not agreed, no key, or the address is not a trusted licence server. */
function licenceRef(consent: Consent, home?: string): string | undefined {
  const key = telemetryDeps.env()[LICENSE_KEY_ENV]?.trim();
  if (!consent.licence_link || !key || licenceOriginProblem(consent.url, "telemetry server", home) !== null) return;
  const keyHash = createHash("sha256").update(key).digest("hex");
  return createHmac("sha256", keyHash).update("kit-telemetry/v1").digest("hex");
}

/**
 * Sends one event in the background when the person opted in; otherwise does nothing (no file read beyond the
 * decision, no request). `root` (a product or kit checkout) gives the kit name and version. `once`: sent at most once
 * per install (first autopilot run). Await `settleTelemetry()` before the process exits.
 */
export function sendTelemetry(
  event: TelemetryEvent,
  props: Record<string, unknown>,
  options: { root?: string; once?: boolean; home?: string } = {},
): void {
  try {
    if (telemetryEnvOff()) return;
    const consent = readConsent(options.home);
    if (!consent?.enabled || !urlOf(consent.url) || !isSecureUrl(urlOf(consent.url) as URL)) return;
    if (options.once) {
      if (consent.sent?.[event]) return;
      consent.sent = { ...consent.sent, [event]: new Date(telemetryDeps.now()).toISOString() };
      writeConsent(consent, options.home);
    }
    const ref = licenceRef(consent, options.home);
    const body = {
      schema: SCHEMA,
      event,
      install_id: consent.install_id,
      props: { ...kitOf(options.root), ...machine(), ...cleanProps(event, props) },
      sent_at: new Date(telemetryDeps.now()).toISOString(),
      ...(ref ? { licence_ref: ref } : {}),
    };
    const request = telemetryDeps
      .fetch(consent.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      .then(
        () => {},
        () => {},
      );
    inflight.add(request);
    void request.finally(() => inflight.delete(request));
  } catch {
    // Telemetry never fails a command: an unreadable decision or a failed write means nothing is sent.
  }
}

/** Kit name and version of `root` (manifest first, else kit.json): the edition's name, never the product's. */
function kitOf(root?: string): Record<string, string> {
  if (!root) return {};
  const manifest = tryReadJson<{ kit?: { version?: string; tagPrefix?: string } }>(join(root, ".kit", "manifest.json"));
  const kitJson = tryReadJson<{ name?: string; version?: string }>(join(root, "kit.json"));
  const out: Record<string, string> = {};
  const version = manifest?.kit?.version ?? kitJson?.version;
  const edition = manifest?.kit?.tagPrefix?.replace(/@$/, "") ?? kitJson?.name;
  if (version && CODE.test(version)) out.version = version;
  if (edition && CODE.test(edition)) out.edition = edition;
  return out;
}

/** Waits for events still in flight (at most `maxMs`), so a command's exit does not cut them off. */
export async function settleTelemetry(maxMs = TIMEOUT_MS + 200): Promise<void> {
  if (inflight.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...inflight]),
    new Promise((done) => {
      timer = setTimeout(done, maxMs);
    }),
  ]);
  clearTimeout(timer);
}

/** A short, stable code for an error: the KitError exit code, else the error's class name. */
export function errorCode(error: unknown): string {
  if (error instanceof KitError) return `exit_${error.code}`;
  const name = error instanceof Error ? error.name : typeof error;
  return CODE.test(name) ? name : "error";
}
