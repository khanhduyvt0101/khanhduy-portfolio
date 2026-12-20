/**
 * Cloudflare Workers entry of the kit: `withKitWatch` wraps a Worker handler with watch (errors, events, logs,
 * feedback, cron check-ins) from one typed config. Replaces the per-product `watch-options.ts` / `analytics.ts`.
 *
 * Cron fix (apps used to patch this one by one): a scheduled run's final
 * `ok` check-in is flushed before the invocation ends. The SDK's default flush budget is 2 s; when ingest answered
 * slower the check-in was dropped and watch reported a finished run as "timed out". Background invocations
 * (scheduled, queue, email, tail) therefore get `backgroundFlushTimeout` (default 15 s). Nobody waits on them.
 * Requests keep the SDK default: their flush runs inside `waitUntil` after the response.
 */
import { current, getGlobalScope, type RequestWatch, type WorkerOptions, withWatch } from "@kit/watch/worker";
import {
  type KitMonitor,
  type KitWatchConfig,
  monitorOptions,
  type ResolvedKitWatch,
  resolveKitWatch,
} from "./config.ts";
import {
  type ErrorContext,
  type EventProps,
  handledWith,
  type KitTrack,
  runCaptured,
  scrubPerson,
  scrubProps,
  trackWith,
} from "./events.ts";
import { watchIdsFrom } from "./headers.ts";

export type { Feedback, FeedbackKind, RequestWatch, WorkerOptions } from "@kit/watch/worker";
export { capture, captureException, feedback, log } from "@kit/watch/worker";
export type { KitMonitor, KitWatchConfig } from "./config.ts";
export type { CoreEvents, ErrorContext, Track } from "./events.ts";
export { moneyUuid } from "./events.ts";
export { WATCH_ID_HEADER, WATCH_SESSION_HEADER, type WatchIds, watchIdsFrom } from "./headers.ts";

/** Flush budget (ms) of scheduled, queue, email and tail invocations. */
export const BACKGROUND_FLUSH_TIMEOUT = 15_000;

export interface KitWorkerConfig extends KitWatchConfig {
  /** Flush budget (ms) of background invocations. Default 15 000. */
  backgroundFlushTimeout?: number;
  /** Extra SDK options (`beforeSend`, `ignoreErrors`, `logs`, `sampleRate`, ...). Kit fields win. */
  sdk?: Partial<Omit<WorkerOptions, "key" | "host" | "release" | "environment" | "service" | "enabled">>;
}

/** The invocation context watch extends: `ctx.watch` is this invocation's client. */
export interface KitContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
  watch?: RequestWatch;
}

/** Same loose handler shape the SDK takes (method signatures, so Cloudflare's wider types are assignable). */
export interface KitHandler<E> {
  fetch?(request: Request, env: E, ctx: KitContext): Response | Promise<Response>;
  scheduled?(controller: unknown, env: E, ctx: KitContext): unknown;
  queue?(batch: unknown, env: E, ctx: KitContext): unknown;
  email?(message: unknown, env: E, ctx: KitContext): unknown;
  tail?(events: unknown, env: E, ctx: KitContext): unknown;
  [key: string]: unknown;
}

const BACKGROUND = ["scheduled", "queue", "email", "tail"] as const;

/** SDK options for one invocation. `background` selects the longer flush budget. */
export function kitWorkerOptions(
  config: KitWorkerConfig,
  background = false,
  resolved: ResolvedKitWatch = resolveKitWatch(config, "worker-api"),
): WorkerOptions {
  const options: WorkerOptions = {
    ...config.sdk,
    key: resolved.key,
    host: resolved.host,
    enabled: resolved.enabled,
    release: resolved.release,
    environment: resolved.environment,
    service: resolved.service,
  };
  if (background) options.flushTimeout = config.backgroundFlushTimeout ?? BACKGROUND_FLUSH_TIMEOUT;
  else if (config.sdk?.flushTimeout !== undefined) options.flushTimeout = config.sdk.flushTimeout;
  return options;
}

/**
 * `export default withKitWatch((env) => ({ productId: "acme", key: env.WATCH_KEY, host: env.WATCH_HOST,
 * release: env.APP_RELEASE, environment: env.APP_ENV }), { fetch, scheduled })`.
 *
 * Every invocation gets its own client (`ctx.watch`, or `kitWatch()` anywhere below the handler), errors that
 * escape are captured and rethrown, and the queue is flushed before the invocation ends.
 */
export function withKitWatch<E, H extends KitHandler<E>>(config: (env: E) => KitWorkerConfig, handler: H): H {
  const inner = labelRequests(handler);
  const wrap = (background: boolean) =>
    withWatch<E, KitHandler<E>>((env) => {
      const given = config(env);
      const resolved = resolveKitWatch(given, "worker-api");
      devLog = resolved.devLog;
      // The isolate's global scope is merged into every invocation: errors and logs carry the product id.
      getGlobalScope().setTag("product", resolved.productId);
      return kitWorkerOptions(given, background, resolved);
    }, inner);
  const out = wrap(false);
  const slow = wrap(true);
  for (const key of BACKGROUND) if (typeof handler[key] === "function") out[key] = slow[key];
  return out as H;
}

/**
 * A request from the product's own client carries its anonymous id and session (`watchHeaders()` in the browser
 * seam): events and errors of that request use them until the handler identifies a user. Never merges persons.
 */
function labelRequests<E, H extends KitHandler<E>>(handler: H): H {
  const fetch = handler.fetch;
  if (typeof fetch !== "function") return handler;
  const out = Object.create(handler) as H;
  for (const key of Object.keys(handler)) (out as KitHandler<E>)[key] = handler[key];
  out.fetch = function (this: unknown, request: Request, env: E, ctx: KitContext) {
    const watch = ctx?.watch;
    if (watch) {
      const ids = watchIdsFrom(request.headers);
      if (ids.distinctId) watch.distinctId ??= ids.distinctId;
      if (ids.sessionId) watch.scope.setTag("session_id", ids.sessionId);
    }
    return fetch.call(this ?? handler, request, env, ctx);
  };
  return out;
}

/** This invocation's client, or null when telemetry is off or outside an invocation. */
export function kitWatch(): RequestWatch | null {
  const watch = current();
  return watch?.client.enabled ? watch : null;
}

let devLog = false;
const state = () => ({ enabled: kitWatch() !== null, devLog });

/** Typed through the product catalogue (`Track<Events>`): maps core names, strips personal data, sends in production. */
export const track: KitTrack = (name, props, distinctId, uuid) =>
  trackWith(state(), (wire, clean, id, key) => void current()?.capture(wire, clean, id, undefined, key))(
    name,
    props,
    distinctId,
    uuid,
  );

/** Identity rule, server side: this invocation's events and errors belong to `userId` (the same id as in the apps). */
export const identifyUser = (userId: string, anonymousId?: string, person?: EventProps): void =>
  void kitWatch()?.identify(userId, person && scrubProps(person), undefined, anonymousId);

/** The SDK's `identify` with person properties scrubbed (rule 5); prefer `identifyUser`. */
export const identify = (id: string, $set?: Record<string, unknown>, $setOnce?: Record<string, unknown>): void =>
  void current()?.identify(id, scrubPerson($set), scrubPerson($setOnce));

/** For `catch` blocks that do not rethrow: reports the error with its context instead of swallowing it. */
export const captureHandled = (error: unknown, context: ErrorContext): void =>
  handledWith(state(), (e, tags) => void current()?.captureException(e, { tags }))(error, context);

/** Runs `fn`; a thrown error is reported once with `context` and rethrown. */
export const withCapture = <T>(context: ErrorContext, fn: () => T | Promise<T>): Promise<T> =>
  runCaptured(captureHandled, context, fn);

/**
 * Runs a scheduled job inside its cron monitor: `in_progress`, then `ok` or `error` with the duration, the final
 * check-in flushed before this resolves. Without watch (tests, local) it just runs `job`.
 *
 * `scheduled: (controller, env, ctx) => kitCron(ctx, { slug: "acme-api-cron", schedule: "0 * * * *" }, () => run(env))`
 */
export function kitCron<T>(ctx: Pick<KitContext, "watch">, monitor: KitMonitor, job: () => T | Promise<T>): Promise<T> {
  const watch = ctx.watch;
  if (!watch?.client.enabled) return (async () => job())();
  return watch.withMonitor(monitor.slug, job, monitor.schedule, monitorOptions(monitor));
}
