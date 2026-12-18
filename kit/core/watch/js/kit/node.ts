/**
 * Bun / Node entry of the kit (bots, services, scripts): `initKit` starts watch from one typed config;
 * `kitMonitor` wraps a scheduled job with cron check-ins and flushes the final one before it resolves;
 * `traceRequest` / `setRequestUser` give servers request traces (one SERVER span per request) from the same config.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import * as sdk from "@kit/watch/node";
import { type KitMonitor, type KitWatchConfig, monitorOptions, resolveKitWatch } from "./config.ts";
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

export type { Feedback, FeedbackKind, NodeOptions, Span, StartSpanOptions, TraceContext } from "@kit/watch/node";
export {
  ai,
  capture,
  captureException,
  flush,
  groupIdentify,
  log,
  register,
  setTag,
  withMonitor,
  wrapHandler,
} from "@kit/watch/node";
export type { KitMonitor, KitWatchConfig } from "./config.ts";
export type { CoreEvents, ErrorContext, Track } from "./events.ts";
export { moneyUuid } from "./events.ts";
export { WATCH_ID_HEADER, WATCH_SESSION_HEADER, type WatchIds, watchIdsFrom } from "./headers.ts";

/** Flush budget (ms) after a monitored job and at shutdown. */
export const BACKGROUND_FLUSH_TIMEOUT = 15_000;

export interface KitNodeConfig extends KitWatchConfig {
  /** Extra SDK options (`beforeSend`, `logs`, `captureUnhandled`, ...). Kit fields win. */
  sdk?: Partial<Omit<sdk.NodeOptions, "key" | "host" | "release" | "environment" | "service" | "enabled">>;
  /** Start the process tracer (watch traces, OTLP `/v1/traces`) for `traceRequest` and `kitTracer()`. Default off. */
  traces?: boolean;
}

/** The process tracer (`startSpan`, a traced `fetch`, `flush`, `close`). */
export type KitTracer = ReturnType<typeof sdk.createTracer>;

let enabled = false;
let devLog = false;
let tracer: KitTracer | null = null;

/**
 * Starts watch for this process: uncaught exceptions and unhandled rejections are captured and queued items are
 * flushed on termination signals (SDK defaults). Returns false when telemetry is off (not production, no key or
 * host, a test runner): every call is a no-op.
 */
export function initKit(config: KitNodeConfig): boolean {
  const resolved = resolveKitWatch(config, "server");
  sdk.init({
    ...config.sdk,
    key: resolved.key,
    host: resolved.host,
    enabled: resolved.enabled,
    release: resolved.release,
    environment: resolved.environment,
    service: resolved.service,
  });
  sdk.register({ product: resolved.productId });
  sdk.getGlobalScope().setTag("product", resolved.productId);
  enabled = resolved.enabled;
  devLog = resolved.devLog;
  void tracer?.close(0).catch(() => false);
  // Same production-only decision as errors and events: the tracer exists only when telemetry is on.
  tracer =
    enabled && config.traces
      ? sdk.createTracer({
          key: resolved.key,
          host: resolved.host,
          service: resolved.service,
          release: resolved.release,
          environment: resolved.environment,
        })
      : null;
  return enabled;
}

/** The process tracer for own spans (an outgoing provider call as a CLIENT span), or null when off. */
export const kitTracer = (): KitTracer | null => tracer;

/** What a request handler may tell its span: whose request it is, and extra attributes. */
export interface KitRequestSpan {
  setUser(id: string | null | undefined): void;
  setAttribute(key: string, value: unknown): void;
}

/** The request as the span needs it. `user`: a known id before the handler runs (e.g. the browser's watch id). */
export interface KitRequestInfo {
  method: string;
  /** The caller's W3C `traceparent` header: the span joins the caller's trace. */
  traceparent?: string | null | undefined;
  user?: string | undefined;
}

const NO_SPAN: KitRequestSpan = { setUser() {}, setAttribute() {} };
const requestSpans = new AsyncLocalStorage<KitRequestSpan>();

/**
 * Runs one request as a SERVER span `METHOD route` (route template, never the raw path), parented on the caller's
 * `traceparent`, with the response status; a 5xx or a thrown error marks the span failed (the error is rethrown).
 * Without a tracer (not production, `traces` off) the handler just runs. Works for any server shape: pass the
 * method and header from a `Request`, a node `IncomingMessage` or a WebSocket upgrade.
 */
export function traceRequest<T extends { status: number }>(
  request: KitRequestInfo,
  route: string,
  handle: (span: KitRequestSpan) => T | Promise<T>,
): Promise<T> {
  if (!tracer) return requestSpans.run(NO_SPAN, async () => handle(NO_SPAN));
  const attrs = {
    "http.route": route,
    "http.request.method": request.method,
    ...(request.user ? { "user.id": request.user } : {}),
  };
  return tracer.startSpan(
    `${request.method} ${route}`,
    attrs,
    (span) => {
      const own: KitRequestSpan = {
        setUser: (id) => {
          if (id) span.setAttribute("user.id", id);
        },
        setAttribute: (key, value) => span.setAttribute(key, value),
      };
      return requestSpans.run(own, async () => {
        const res = await handle(own);
        span.setAttribute("http.response.status_code", res.status);
        if (res.status >= 500) span.setError(new Error(`HTTP ${res.status}`));
        return res;
      });
    },
    { parent: request.traceparent ?? null, kind: 2 },
  );
}

/**
 * Identity rule inside a request: errors and logs of this request (its `wrapHandler` scope) and its trace span
 * belong to `userId` (the same id as in the apps). Call it inside a request (`wrapHandler` and/or `traceRequest`).
 */
export function setRequestUser(userId: string | null | undefined): void {
  if (!userId) return;
  sdk.setUser({ id: userId });
  requestSpans.getStore()?.setUser(userId);
}

/** Typed through the product catalogue (`Track<Events>`). Without a `distinctId` the event belongs to `system`. */
export const track: KitTrack = (name, props, distinctId, uuid) =>
  trackWith({ enabled, devLog }, (wire, clean, id, key) =>
    sdk.capture(id ?? "system", wire, clean, key ? { uuid: key } : {}),
  )(name, props, distinctId, uuid);

/** Identity rule, server side: `userId` is the same id as in the apps; `anonymousId` links earlier anonymous events. */
export function identifyUser(userId: string, anonymousId?: string, person?: EventProps): void {
  // No key with an `undefined` value: products may typecheck this source with `exactOptionalPropertyTypes`.
  if (enabled)
    sdk.identify({
      distinctId: userId,
      ...(anonymousId ? { anonDistinctId: anonymousId } : {}),
      ...(person ? { properties: { $set: scrubProps(person) } } : {}),
    });
}

type Dict = Record<string, unknown>;
const isDict = (v: unknown): v is Dict => typeof v === "object" && v !== null && !Array.isArray(v);
/** Person properties of the SDK's `identify` object form (`{ $set, $set_once }` or plain keys), scrubbed. */
const scrubIdentifyProps = (p: Dict): Dict => {
  const set = isDict(p.$set) ? p.$set : Object.fromEntries(Object.entries(p).filter(([k]) => !k.startsWith("$")));
  return { $set: scrubPerson(set) ?? {}, $set_once: scrubPerson(isDict(p.$set_once) ? p.$set_once : {}) ?? {} };
};

/** The SDK's `identify` with person properties scrubbed (rule 5: no email, name or free text); prefer `identifyUser`. */
export const identify: typeof sdk.identify = (a, $set, $setOnce) =>
  typeof a === "string"
    ? sdk.identify(a, scrubPerson($set), scrubPerson($setOnce))
    : sdk.identify(a.properties ? { ...a, properties: scrubIdentifyProps(a.properties) } : a);

/** For `catch` blocks that do not rethrow. `context.user` (a user id) becomes the person of the error. */
export const captureHandled = (error: unknown, context: ErrorContext): void =>
  handledWith({ enabled, devLog }, (e, tags) => {
    const { user, ...rest } = tags;
    sdk.captureException(e, user ? { tags: rest, distinctId: user, user: { id: user } } : { tags: rest });
  })(error, context);

/** Runs `fn` (a command, a job); a thrown error is reported once with `context` and rethrown. */
export const withCapture = <T>(context: ErrorContext, fn: () => T | Promise<T>): Promise<T> =>
  runCaptured(captureHandled, context, fn);

/** `$feedback` event for `distinctId`. Returns the event id, or undefined when off or the kind is invalid. */
export function feedback(f: sdk.Feedback, distinctId: string): string | undefined {
  return enabled ? sdk.feedback({ ...f, distinctId }) : undefined;
}

/** Runs `job` inside its cron monitor and flushes the final check-in before resolving (or rethrowing). */
export async function kitMonitor<T>(monitor: KitMonitor, job: () => T | Promise<T>): Promise<T> {
  if (!enabled) return job();
  try {
    return await sdk.withMonitor(monitor.slug, job, monitor.schedule, monitorOptions(monitor));
  } finally {
    await sdk.flush(BACKGROUND_FLUSH_TIMEOUT).catch(() => false);
  }
}

/** Flushes and stops the client and the tracer. Call before the process exits. */
export async function shutdown(timeout = BACKGROUND_FLUSH_TIMEOUT): Promise<boolean> {
  const [sent, spans] = await Promise.all([sdk.close(timeout), tracer?.close(timeout) ?? true]);
  tracer = null;
  return sent && spans;
}
