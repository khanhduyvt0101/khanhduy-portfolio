/**
 * Cashbook for product code: the one writer of money data in a product. Cost: a `guard()` / `guardedFetch()` wrapper
 * around the vendored guard client (`./spend-guard.ts`, copied verbatim from services/cashbook/sdk/ts under
 * its old name; see ../UPSTREAM.json). Revenue: one typed `recordRevenue()` entry call.
 *
 * The decision never waits on the network when the client fails open (production): it is taken in-process from the
 * guard state the client refreshes in the background. Only a fail-closed client without any state yet (a fresh
 * preview or development process) waits once, at most `readyTimeoutMs`, for the first state.
 *
 * Environment rule (`docs/standards/environments.md`): `environment` is explicit, one of the four kit names, and
 * every entry carries it with the product id. Cost is recorded from EVERY environment under its real tag; a missing
 * or unknown value is sent as `unknown`, never as production. In production a missing credential throws at startup;
 * under a test runner the wrapper is off unless the url is loopback (a local fake).
 */
// Relative on purpose: core modules sit side by side in the kit and in a product (`kit/core/<module>`).
import {
  ENVIRONMENT_ALIASES,
  ENVIRONMENTS,
  isTestRunner,
  type KitEnvironment,
  resolveEnvironment,
} from "../../config/src/environment.ts";
import {
  type CheckArgs,
  createSpendGuard,
  type GuardResult,
  type SpendGuard,
  type SpendGuardOptions,
} from "./spend-guard.ts";

export type { CheckArgs, Decision, GuardResult, ReportArgs, SpendGuard } from "./spend-guard.ts";

export interface CashbookConfig {
  /** Fleet id of the product (`fleet.json` id). Sent as `project`. */
  productId: string;
  /** Base URL of the cashbook server (`CASHBOOK_URL`). Missing url or key: see `missingCredential`. */
  url?: string | undefined;
  /** The client's HMAC secret (`CASHBOOK_SECRET`). Signs every request; it is never sent itself. */
  key?: string | undefined;
  /** Client id the secret belongs to (`CASHBOOK_CLIENT`, e.g. `<productId>-worker`). Default: `productId`. */
  client?: string | undefined;
  /**
   * Required and explicit, from the deploy config (`APP_ENV`): `production`, `preview`, `development` or `test`.
   * Sent on every request. Missing or any other value = `unknown`: guarded and recorded as non-production.
   */
  environment: string | undefined;
  /**
   * Production without url or key: `error` (default) throws from `createCashbook`, so the process or the first
   * request fails loudly instead of running every paid call unguarded and unrecorded; `warn` logs once and runs as
   * a no-op (a product that has no cashbook server). Outside production a missing credential always warns.
   */
  missingCredential?: "error" | "warn" | undefined;
  /**
   * The company runs no cashbook and said so (`CASHBOOK_URL=none`, see `cashbookEnv`): a quiet no-op in every
   * environment, no error and no warning. Unset (the default) keeps the rules above.
   */
  absent?: boolean | undefined;
  /**
   * What to answer while no guard state was ever loaded (cold start, server unreachable): `open` = allow,
   * `closed` = deny. Default = the client's own rule: `open` in production, `closed` otherwise.
   */
  failMode?: "open" | "closed" | undefined;
  /** Cloudflare Workers: keeps state pulls and usage reports alive after the response. See `setWaitUntil`. */
  waitUntil?: ((p: Promise<unknown>) => void) | undefined;
  /** Cloudflare Access service token, when the server sits behind Access (Workers cannot reach a private network). */
  accessClientId?: string | undefined;
  accessClientSecret?: string | undefined;
  /** Fail-closed only: longest wait for the first guard state before deciding (default 2000 ms). */
  readyTimeoutMs?: number | undefined;
  /** `fetch` used to talk to the cashbook server (tests). `guardedFetch` always uses the global `fetch`. */
  fetch?: typeof fetch | undefined;
  /** Delivery errors (unreachable, rejected entries). Never thrown into product code. */
  onError?: ((error: unknown) => void) | undefined;
}

/**
 * One paid call. Exactly the fields the server validates: `vendor` and `feature` are lowercase slugs
 * (`[a-z0-9][a-z0-9._:-]{0,60}`), `usd` is the estimated cost (0..10000), `subject` is who the cost is for
 * (user, workspace, guild or IP; at most 200 characters) and feeds per-subject rules.
 */
export type CostCall = CheckArgs;

/** `guardedFetch` call: `cost` reads the real cost in USD from a clone of the response (default: the estimate). */
export type CostFetchCall = CostCall & { cost?: (response: Response) => number | Promise<number> };

export interface CostRun {
  decision: GuardResult;
  /** True when the guard answered `degrade`: take the cheaper path the product already has. */
  degraded: boolean;
  /** Real cost in USD of this call. Without it the estimate (`call.usd`) is reported. */
  setCost(usd: number): void;
}

/** Thrown by `guard()` and `guardedFetch()` when the guard denies the call. The paid call did not run. */
export class GuardBlockedError extends Error {
  override readonly name = "GuardBlockedError";
  readonly call: CostCall;
  readonly result: GuardResult;
  constructor(call: CostCall, result: GuardResult) {
    super(`paid call blocked: ${call.vendor}/${call.feature ?? "*"}: ${result.reason}`);
    this.call = call;
    this.result = result;
  }
}

/**
 * One revenue fact from a payment provider or store. Gross and positive: a refund is the same shape with
 * `refund: true` (the server books it as negative revenue). No fees, tax or payouts: this is not accounting.
 */
export interface RevenueEntry {
  /** Idempotency key: the provider's order, transaction or refund id. The same id is booked once. */
  id: string;
  /** Gross amount the customer paid (or got back), in minor units of `currency` (cents). */
  amountMinor: number;
  /**
   * The exact amount in millionths of the major unit, when it is not a whole minor unit (a pay-per-event run of
   * $0.003 = 3000). The server sums it exactly; `amountMinor` is then its rounding, kept for older servers.
   */
  amountMicros?: number;
  /** ISO 4217 code, any case (`usd`, `VND`). The original currency: the server converts. */
  currency: string;
  /** Payment provider or store, a lowercase slug (`stripe`, `revenuecat`, `app-store`). */
  vendor: string;
  /** When the customer paid or was refunded (the provider's timestamp, not the time the webhook arrived). */
  occurredAt: Date | string;
  refund?: boolean;
}

export type RevenueResult = { recorded: true } | { recorded: false; reason: "off" | "unsupported" | "failed" };

export interface Cashbook {
  /** False when url or key is missing or a test runner has no loopback url: calls run unguarded, nothing is sent. */
  readonly enabled: boolean;
  /** The resolved environment every entry is tagged with. */
  readonly environment: KitEnvironment | "unknown";
  /** The underlying client (`decide`, `checkRemote`, `report`, `ready`, ...), or null when not enabled. */
  readonly client: SpendGuard | null;
  guard<T>(call: CostCall, fn: (run: CostRun) => T | Promise<T>): Promise<T>;
  guardedFetch(call: CostFetchCall, input: string | URL | Request, init?: RequestInit): Promise<Response>;
  /**
   * Records one revenue entry, tagged with product id and environment. Never throws and never retries on its own
   * (the provider redelivers webhooks; the id makes that safe). `unsupported` = the server does not take revenue
   * yet: nothing is recorded, one clear log line.
   */
  recordRevenue(entry: RevenueEntry): Promise<RevenueResult>;
  /** Workers: call at the start of every request with `ctx.waitUntil.bind(ctx)`. */
  setWaitUntil(fn: ((p: Promise<unknown>) => void) | undefined): void;
  /** Send queued usage reports now. */
  flush(): Promise<void>;
  /** Graceful shutdown of a long-running process: flush, bounded by `timeoutMs` (default 3000). */
  close(timeoutMs?: number): Promise<void>;
}

const NOT_CONFIGURED: GuardResult = {
  decision: "allow",
  status: "unknown",
  reason: "cashbook not configured",
  rule: null,
  remaining: null,
  source: "offline",
};

let warned = false;
let revenueUnsupported = false;

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\]|[^/]*\.localhost)$/;
const SLUG = /^[a-z0-9][a-z0-9._:-]{0,60}$/;
const enc = new TextEncoder();
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * The tag the server stores for each kit environment. Transitional: the server keys its
 * production counters on `prod` and its non-production ceilings on these names. One to one, so nothing is merged.
 */
const WIRE_ENV: Record<KitEnvironment | "unknown", string> = {
  production: "prod",
  preview: "staging",
  development: "dev",
  test: "test",
  unknown: "unknown",
};

/** The `env` sent to the server for a declared environment; missing or not a kit name is `unknown`. */
export function wireEnvironment(environment: string | undefined): string {
  return WIRE_ENV[resolveEnvironment(environment)];
}

/**
 * The three connection values from an environment record: `CASHBOOK_URL`, `CASHBOOK_SECRET`, `CASHBOOK_CLIENT`.
 * Transitional: the old `SPEND_*` names are still read (new wins) until every host is renamed.
 * A server behind an access proxy also needs its service token, `CF_ACCESS_CLIENT_ID` + `CF_ACCESS_CLIENT_SECRET`
 * (both or neither): Workers reach the server only through the public hostname, so without them every call is refused.
 */
export function cashbookEnv(env: {
  CASHBOOK_URL?: string | undefined;
  CASHBOOK_SECRET?: string | undefined;
  CASHBOOK_CLIENT?: string | undefined;
  SPEND_URL?: string | undefined;
  SPEND_SECRET?: string | undefined;
  SPEND_CLIENT?: string | undefined;
  CF_ACCESS_CLIENT_ID?: string | undefined;
  CF_ACCESS_CLIENT_SECRET?: string | undefined;
}): {
  url: string | undefined;
  key: string | undefined;
  client: string | undefined;
  accessClientId: string | undefined;
  accessClientSecret: string | undefined;
  absent?: true;
} {
  const pick = (a: string | undefined, b?: string | undefined) => a?.trim() || b?.trim() || undefined;
  const accessClientId = pick(env.CF_ACCESS_CLIENT_ID);
  const accessClientSecret = pick(env.CF_ACCESS_CLIENT_SECRET);
  const access = accessClientId && accessClientSecret;
  // `CASHBOOK_URL=none`: the product declares that there is no cashbook server (a company chooses its services).
  if (env.CASHBOOK_URL?.trim().toLowerCase() === "none")
    return {
      url: undefined,
      key: undefined,
      client: undefined,
      accessClientId: undefined,
      accessClientSecret: undefined,
      absent: true,
    };
  return {
    url: pick(env.CASHBOOK_URL, env.SPEND_URL),
    key: pick(env.CASHBOOK_SECRET, env.SPEND_SECRET),
    client: pick(env.CASHBOOK_CLIENT, env.SPEND_CLIENT),
    accessClientId: access ? accessClientId : undefined,
    accessClientSecret: access ? accessClientSecret : undefined,
  };
}

function isLoopback(url: string): boolean {
  try {
    return LOOPBACK.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

function clientOptions(config: CashbookConfig, url: string, key: string): SpendGuardOptions {
  const options: SpendGuardOptions = {
    url,
    secret: key,
    client: config.client ?? config.productId,
    project: config.productId,
    // Always set: the vendored client treats a missing env as prod.
    env: wireEnvironment(config.environment),
  };
  if (config.failMode !== undefined) options.failOpen = config.failMode === "open";
  if (config.waitUntil !== undefined) options.waitUntil = config.waitUntil;
  if (config.accessClientId !== undefined) options.accessClientId = config.accessClientId;
  if (config.accessClientSecret !== undefined) options.accessClientSecret = config.accessClientSecret;
  if (config.fetch !== undefined) options.fetch = config.fetch;
  if (config.onError !== undefined) options.onError = config.onError;
  return options;
}

/** What the wrapper cannot read from the config: where it runs. Injectable for tests. */
export interface CashbookRuntime {
  testRunner?: boolean;
}

export function createCashbook(config: CashbookConfig, runtime: CashbookRuntime = {}): Cashbook {
  const environment = resolveEnvironment(config.environment);
  const testRunner = runtime.testRunner ?? isTestRunner();
  // A value that is not a kit name (an older `prod`, `staging`, ...) would book production money as `unknown`:
  // stop at startup instead. A missing value stays `unknown` as documented.
  const declared = config.environment?.trim();
  if (declared && environment === "unknown" && !testRunner)
    throw new Error(
      `[cashbook] ${config.productId}: environment "${declared}" is not a kit name. Use ${ENVIRONMENTS.join(", ")}` +
        (ENVIRONMENT_ALIASES[declared.toLowerCase()]
          ? ` ("${declared}" becomes "${ENVIRONMENT_ALIASES[declared.toLowerCase()]}").`
          : "."),
    );
  // A test run must never reach a real server: only a loopback url (a local fake) is used.
  const testOff = !!config.url && testRunner && !isLoopback(config.url);
  const { url, key } = config;
  const missing = !url || !key;
  if (missing && environment === "production" && !testRunner && config.missingCredential !== "warn" && !config.absent)
    throw new Error(
      `[cashbook] ${config.productId} runs in production without CASHBOOK_URL or CASHBOOK_SECRET: every paid call ` +
        'would run unguarded and unrecorded. Set both, or pass missingCredential: "warn" if this product has no cashbook.',
    );
  const client = url && key && !testOff ? createSpendGuard(clientOptions(config, url, key)) : null;
  if (!client && !warned && !config.absent) {
    warned = true;
    const why = testOff ? "test runner and the url is not loopback" : "url or key missing";
    console.warn(`[cashbook] off for ${config.productId} (${environment}): ${why}, paid calls run unguarded`);
  }
  const readyTimeoutMs = config.readyTimeoutMs ?? 2000;

  async function guard<T>(call: CostCall, fn: (run: CostRun) => T | Promise<T>): Promise<T> {
    if (!client) return fn({ decision: NOT_CONFIGURED, degraded: false, setCost() {} });
    let decision = client.decide(call);
    // Fail closed and no state yet: wait once for the first state instead of refusing every cold start.
    if (decision.source === "offline" && decision.decision === "deny") {
      await client.ready(readyTimeoutMs);
      decision = client.decide(call);
    }
    if (decision.decision === "deny") {
      client.report({ ...call, usd: 0, outcome: "denied" });
      throw new GuardBlockedError(call, decision);
    }
    const degraded = decision.decision === "degrade";
    const spent: { usd?: number } = {};
    const run: CostRun = {
      decision,
      degraded,
      setCost(usd) {
        spent.usd = usd;
      },
    };
    try {
      const value = await fn(run);
      client.report({ ...call, usd: spent.usd ?? call.usd ?? 0, outcome: degraded ? "degraded" : "ok" });
      return value;
    } catch (error) {
      // A failed paid call usually still costs: count the real cost when known, else the estimate.
      client.report({ ...call, usd: spent.usd ?? call.usd ?? 0, outcome: "failed" });
      throw error;
    }
  }

  function guardedFetch(call: CostFetchCall, input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const { cost, ...base } = call;
    return guard(base, async (run) => {
      const response = await fetch(input, init);
      // A request the vendor refused is not billed; a thrown fetch (timeout, reset) is counted by guard().
      if (!response.ok) run.setCost(0);
      else if (cost) {
        try {
          // Bun types clone() as the undici Response; it is the same object shape.
          run.setCost(await cost(response.clone() as Response));
        } catch (error) {
          config.onError?.(error);
        }
      }
      return response;
    });
  }

  /** One signed `POST /v1/op`, the same signature the guard client sends. Returns the status and the JSON body. */
  async function op(uuid: string, name: string, args: Record<string, unknown>) {
    const raw = JSON.stringify({ uuid, op: name, args });
    const sender = config.client ?? config.productId;
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomUUID().replace(/-/g, "");
    const digest = hex(await crypto.subtle.digest("SHA-256", enc.encode(raw)));
    const hmac = await crypto.subtle.importKey("raw", enc.encode(key ?? ""), { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
    ]);
    const signature = hex(await crypto.subtle.sign("HMAC", hmac, enc.encode(`${sender}.${ts}.${nonce}.${digest}`)));
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-spend-client": sender,
      "x-spend-timestamp": ts,
      "x-spend-nonce": nonce,
      "x-spend-signature": signature,
    };
    if (config.accessClientId && config.accessClientSecret)
      Object.assign(headers, {
        "cf-access-client-id": config.accessClientId,
        "cf-access-client-secret": config.accessClientSecret,
      });
    const response = await (config.fetch ?? fetch)(`${(url ?? "").replace(/\/+$/, "")}/v1/op`, {
      method: "POST",
      headers,
      body: raw,
      signal: AbortSignal.timeout(3000),
    });
    const body = (await response.json().catch(() => ({}))) as { error?: unknown };
    return { status: response.status, error: String(body.error ?? "") };
  }

  async function recordRevenue(entry: RevenueEntry): Promise<RevenueResult> {
    if (!client) return { recorded: false, reason: "off" };
    try {
      const occurredAt = new Date(entry.occurredAt);
      const currency = entry.currency.trim().toUpperCase();
      if (!entry.id || !SLUG.test(entry.vendor) || !/^[A-Z]{3}$/.test(currency) || Number.isNaN(occurredAt.getTime()))
        throw new Error("revenue entry needs id, a vendor slug, a 3-letter currency and a valid occurredAt");
      if (entry.amountMicros !== undefined && (!Number.isSafeInteger(entry.amountMicros) || entry.amountMicros < 0))
        throw new Error("revenue amountMicros must be a non-negative integer (millionths of the major unit)");
      if (!Number.isSafeInteger(entry.amountMinor) || entry.amountMinor < 0)
        throw new Error("revenue amountMinor must be a non-negative integer (minor units); a refund sets refund: true");
      const refund = entry.refund === true;
      // The server applies a write once per uuid: derived from the provider's id, so a redelivered webhook is a replay.
      const natural = `revenue:${config.productId}:${entry.vendor}:${entry.id}:${refund ? "refund" : "sale"}`;
      const uuid = `rev-${hex(await crypto.subtle.digest("SHA-256", enc.encode(natural))).slice(0, 40)}`;
      const answer = await op(uuid, "revenue", {
        id: entry.id,
        project: config.productId,
        env: wireEnvironment(config.environment),
        vendor: entry.vendor,
        amount_minor: entry.amountMinor,
        ...(entry.amountMicros !== undefined ? { amount_micros: entry.amountMicros } : {}),
        currency,
        occurred_at: occurredAt.toISOString(),
        refund,
      });
      if (answer.status >= 200 && answer.status < 300) return { recorded: true };
      if ([404, 405, 501].includes(answer.status) || /^unknown op\b/.test(answer.error)) {
        if (!revenueUnsupported)
          console.warn(
            '[cashbook] the server does not take revenue entries yet (op "revenue"): nothing was recorded. ' +
              "Revenue stays with the hub's collectors until the server supports it.",
          );
        revenueUnsupported = true;
        return { recorded: false, reason: "unsupported" };
      }
      throw new Error(`cashbook revenue ${answer.status} ${answer.error}`);
    } catch (error) {
      config.onError?.(error);
      return { recorded: false, reason: "failed" };
    }
  }

  return {
    enabled: client !== null,
    environment,
    recordRevenue,
    client,
    guard,
    guardedFetch,
    setWaitUntil: (fn) => client?.setWaitUntil(fn),
    flush: () => client?.flush() ?? Promise.resolve(),
    close: (timeoutMs) => client?.close(timeoutMs) ?? Promise.resolve(),
  };
}
