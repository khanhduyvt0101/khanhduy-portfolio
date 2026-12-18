/**
 * The one watch config every runtime entry (worker, browser, node) takes, and the one place that decides whether
 * anything is sent. Rule: telemetry is sent only from production. Every other environment is a no-op sink.
 */
// Relative on purpose: core modules sit side by side in the kit and in a product (`kit/core/<module>`).
import { isTestRunner, type KitEnvironment, resolveEnvironment } from "../../../config/src/environment.ts";

// The vocabulary and its resolver live in `core/config` (one definition for watch, cashbook and pack scripts).
export {
  deployTarget,
  ENVIRONMENT_VAR,
  ENVIRONMENTS,
  isTestRunner,
  type KitEnvironment,
  resolveEnvironment,
} from "../../../config/src/environment.ts";

export interface KitWatchConfig {
  /** Fleet id of the product (`fleet.json`): lowercase `[a-z0-9-]`. Sent as the `product` tag. */
  productId: string;
  /** Production ingest key (public, write-only). It exists only in the production config. Missing = off. */
  key?: string | undefined;
  /** Ingest host, e.g. `https://watch-in.example.com`. Missing = off. */
  host?: string | undefined;
  /** Release id on every item: `<product>-<unit>@<semver+build|12-char sha>` (`releaseId`). Default `dev`. */
  release?: string | undefined;
  /**
   * Required and explicit: `production`, `preview`, `development` or `test`, from the deploy config, never guessed
   * from a hostname. Only `production` sends. Missing or unknown = off.
   */
  environment: string | undefined;
  /** Stable component id (`worker-api`, `web`, `bot`). Default per runtime entry. */
  service?: string | undefined;
  /**
   * Escape hatch for testing the pipeline end to end from a non-production environment: `KIT_WATCH_FORCE`, the id
   * of a separate non-production project, with that project's key in `forceKey` (`KIT_WATCH_FORCE_KEY`). Refused
   * in production, when the project equals `productId` or when the key equals `key`. Items keep the real environment.
   */
  force?: string | undefined;
  forceKey?: string | undefined;
}

export interface ResolvedKitWatch {
  /** True only when items are really sent. */
  enabled: boolean;
  /** Why it is off (or `production` / `forced`). */
  reason: string;
  /** Development only: event and error names are printed locally instead of sent. */
  devLog: boolean;
  forced: boolean;
  productId: string;
  key: string;
  host: string;
  release: string;
  environment: KitEnvironment | "unknown";
  service: string;
}

/** What the wrapper cannot read from the config: where it runs. Injectable for tests. */
export interface KitRuntime {
  /** Running under a test runner: sends are allowed to a loopback ingest (a local fake) only. */
  testRunner?: boolean;
  /** Browser only: origin of the page. */
  origin?: string;
  /** Browser only: the production origins of the product. The page origin must be one of them. */
  productionOrigins?: readonly string[];
}

const PRODUCT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\]|[^/]*\.localhost)$/;

/** True when `id` is a valid fleet id. */
export const isProductId = (id: unknown): id is string => typeof id === "string" && PRODUCT_ID.test(id);

const hostname = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};
const isLoopback = (url: string): boolean => LOOPBACK.test(hostname(url));

/**
 * The environment resolver. Sends only when `environment` is `production` and a valid product id, a key and a host
 * are present. Fail closed: a missing or unknown environment is off; a test runner is off unless the ingest host
 * is loopback (a local fake); a browser page outside `productionOrigins` (or on localhost) is off.
 */
export function resolveKitWatch(
  config: KitWatchConfig,
  defaultService: string,
  runtime: KitRuntime = {},
): ResolvedKitWatch {
  const environment = resolveEnvironment(config.environment);
  const host = (config.host?.trim() ?? "").replace(/\/+$/, "");
  const prodKey = config.key?.trim() ?? "";
  const force = config.force?.trim() ?? "";
  const forceKey = config.forceKey?.trim() ?? "";
  let key = prodKey;
  let forced = false;
  let reason = "";
  if (!isProductId(config.productId)) reason = "product id is not a fleet id";
  else if (host === "") reason = "no host";
  else if ((runtime.testRunner ?? isTestRunner()) && !isLoopback(host)) reason = "test runner";
  else if (force !== "") {
    if (environment === "production") reason = "KIT_WATCH_FORCE is refused in production";
    else if (!isProductId(force) || force === config.productId) reason = "KIT_WATCH_FORCE must name another project";
    else if (forceKey === "" || forceKey === prodKey) reason = "KIT_WATCH_FORCE needs its own non-production key";
    else {
      key = forceKey;
      forced = true;
    }
  } else if (environment !== "production") reason = `environment is ${environment}`;
  else if (key === "") reason = "no key";
  else if (runtime.origin !== undefined) {
    const origins = (runtime.productionOrigins ?? []).map((o) => o.replace(/\/+$/, ""));
    if (isLoopback(runtime.origin) || !origins.includes(runtime.origin)) reason = "page origin is not production";
  }
  const enabled = reason === "";
  if (forced && enabled)
    console.warn(`[watch] KIT_WATCH_FORCE: sending ${environment} telemetry to project ${force}. Remove it when done.`);
  return {
    enabled,
    reason: enabled ? (forced ? "forced" : "production") : reason,
    devLog: !enabled && environment === "development",
    forced: forced && enabled,
    productId: forced && enabled ? force : config.productId,
    key: enabled ? key : "",
    host,
    release: config.release?.trim() || "dev",
    environment,
    service: config.service?.trim() || defaultService,
  };
}

/**
 * Release id format (tracking.md rule 16): `<product>-<unit>@<version>`, version = `<semver>+<build>` for store or
 * installed artefacts, the 12-character git sha for continuously deployed units. Example: `acme-website@0123456789ab`.
 */
export const RELEASE_FORMAT = /^[a-z0-9-]+@(\d+\.\d+\.\d+\+[0-9a-z.]+|[0-9a-f]{12})$/;

/** `releaseId("acme", "api", sha)`: a git sha is cut to 12 characters; a semver must carry its `+build`. */
export function releaseId(product: string, unit: string, version: string): string {
  const v = version.trim();
  return `${product}-${unit}@${/^[0-9a-f]{12,40}$/.test(v) ? v.slice(0, 12) : v}`;
}

/**
 * Why `release` is not a valid production release id, or null when it is. Deploy checks stop on a non-null answer
 * before anything is built (blank, `dev`, `unknown` or another shape).
 */
export function releaseProblem(release: string | undefined): string | null {
  const r = release?.trim() ?? "";
  if (r === "" || r === "dev" || r === "unknown") return `release is ${r === "" ? "blank" : `"${r}"`}`;
  if (!RELEASE_FORMAT.test(r)) return `release "${r}" is not <product>-<unit>@<semver+build|12-char sha>`;
  return null;
}

/** Cron monitor of a scheduled job: slug, crontab and the margins (minutes) before watch opens an issue. */
export interface KitMonitor {
  slug: string;
  /** Five-field crontab, the same string as the trigger in wrangler.jsonc (for example `0 * * * *`). */
  schedule: string;
  /** Minutes a check-in may be late before the run counts as missed. Default 5. */
  marginMinutes?: number;
  /** Minutes before an open run counts as timed out. Default 10. */
  maxRuntimeMinutes?: number;
  /** IANA timezone of the crontab. Default UTC. */
  timezone?: string;
}

export const monitorOptions = (m: KitMonitor) => ({
  checkin_margin: m.marginMinutes ?? 5,
  max_runtime: m.maxRuntimeMinutes ?? 10,
  timezone: m.timezone ?? "UTC",
});
