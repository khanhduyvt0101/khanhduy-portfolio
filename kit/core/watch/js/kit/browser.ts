/**
 * Browser entry of the kit: `initKit` starts watch (page views, autocapture, errors, web vitals, replay when
 * enabled) from one typed config. Call it once from the client entry; it does nothing during SSR.
 */
import { type BrowserOptions, type BrowserWatch, type Feedback, watch } from "@kit/watch/browser";
import { type KitWatchConfig, resolveKitWatch } from "./config.ts";
import {
  type ErrorContext,
  type EventProps,
  handledWith,
  type KitTrack,
  scrubPerson,
  scrubProps,
  trackWith,
} from "./events.ts";

export type { BrowserOptions, BrowserWatch, Feedback, FeedbackKind } from "@kit/watch/browser";
export { captureException, reset } from "@kit/watch/browser";
export type { KitWatchConfig } from "./config.ts";
export type { CoreEvents, ErrorContext, Track } from "./events.ts";

export interface KitBrowserConfig extends KitWatchConfig {
  /**
   * Origins of the production site (`https://example.com`). Nothing is sent from any other page origin (localhost,
   * previews), even with a production key and `environment: "production"`.
   */
  productionOrigins: readonly string[];
  /** Extra SDK options (`replay`, `autocapture`, `beforeCapture`, `persistence`, ...). Kit fields win. */
  sdk?: Partial<Omit<BrowserOptions, "key" | "host" | "release" | "environment" | "service" | "enabled">>;
}

let started: BrowserWatch | null = null;
let devLog = false;

/** Session replay, when a product turns it on, hides text, input values and images unless it says otherwise. */
export const REPLAY_PRIVACY = {
  maskAllInputs: true,
  maskTextSelector: "*",
  blockSelector: "img, picture, video, canvas, svg image",
} as const;

/** Starts watch in the browser. Returns the client, or null when telemetry is off or there is no `window`. */
export function initKit(config: KitBrowserConfig): BrowserWatch | null {
  if (started) return started;
  if (typeof window === "undefined") return null;
  const resolved = resolveKitWatch(config, "web", {
    origin: window.location.origin,
    productionOrigins: config.productionOrigins,
  });
  devLog = resolved.devLog;
  if (!resolved.enabled) return null;
  const replay = config.sdk?.replay;
  watch.init({
    respectDnt: true,
    ...config.sdk,
    ...(replay ? { replay: { ...REPLAY_PRIVACY, ...(replay === true ? {} : replay) } } : {}),
    key: resolved.key,
    host: resolved.host,
    release: resolved.release,
    environment: resolved.environment,
    service: resolved.service,
  });
  watch.register({ product: resolved.productId });
  watch.setTag("product", resolved.productId);
  started = watch;
  // A page without DOM events (test stubs, non-DOM runtimes) still starts watch; only chat-open counting is skipped.
  if (typeof window.addEventListener === "function") window.addEventListener(SUPPORT_CHAT_OPENED, onChatOpened);
  return started;
}

/**
 * DOM event the support chat (`kit/core/support-chat`, `CHAT_OPENED_EVENT`) fires on `window` each time it opens;
 * the same string there. Sent as `support_chat_opened {returning}` (sent by this entry like page views; not a core
 * catalogue event, native apps have no chat), so every product with chat counts opens without wiring, not only
 * clicks on its own "Chat with us" buttons.
 */
export const SUPPORT_CHAT_OPENED = "kit-support-chat:opened";

function onChatOpened(event: Event): void {
  const returning = (event as CustomEvent<{ returning?: unknown } | null>).detail?.returning === true;
  started?.capture("support_chat_opened", { returning });
}

/** The started client, or null. */
export const kitWatch = (): BrowserWatch | null => started;

/**
 * Sends one `$feedback` event (kind `thumbs`, `free_text`, `cancel_reason`, `paywall_reason`, `scan_correction`).
 * Returns the event id, or undefined when telemetry is off or the kind is invalid.
 */
export const feedback = (f: Feedback): string | undefined => started?.feedback(f);

const state = () => ({ enabled: started !== null, devLog });

/** Typed through the product catalogue (`Track<Events>`): maps core names, strips personal data, sends in production. */
export const track: KitTrack = (name, props) =>
  trackWith(state(), (wire, clean) => void started?.capture(wire, clean))(name, props);

/** Identity rule: call on sign-in. Links the anonymous history of this browser to `userId` (the server's user id). */
export const identifyUser = (userId: string, person?: EventProps): void =>
  started?.identify(userId, person && scrubProps(person));

/**
 * The SDK's `identify`, `setPersonProperties` and `capture`, with person properties (`$set`, `$set_once`) scrubbed like
 * event properties (rule 5: no email, name or free text on a person). Prefer `identifyUser`.
 */
export const identify: BrowserWatch["identify"] = (id, $set, $setOnce) =>
  watch.identify(id, scrubPerson($set), scrubPerson($setOnce));
export const setPersonProperties: BrowserWatch["setPersonProperties"] = ($set, $setOnce) =>
  watch.setPersonProperties(scrubPerson($set), scrubPerson($setOnce));
export const capture: BrowserWatch["capture"] = (name, props, opts) => {
  if (!opts) return watch.capture(name, props, opts);
  const { $set, $set_once, ...rest } = opts;
  const set = scrubPerson($set);
  const setOnce = scrubPerson($set_once);
  // conditional keys: products compile the kit with exactOptionalPropertyTypes
  return watch.capture(name, props, {
    ...rest,
    ...(set ? { $set: set } : {}),
    ...(setOnce ? { $set_once: setOnce } : {}),
  });
};

/** Identity rule: call on sign-out. The browser gets a new anonymous id. */
export const resetUser = (): void => started?.reset();

/** For `catch` blocks that do not rethrow: reports the error with its context instead of swallowing it. */
export const captureHandled = (error: unknown, context: ErrorContext): void =>
  handledWith(state(), (e, tags) => void started?.captureException(e, { tags }))(error, context);

/** Whether this browser sends analytics: false after the opt-out switch or with Do Not Track (true when off). */
export const isTrackingAllowed = (): boolean => !(started?.hasOptedOut() ?? false);

/** The opt-out switch: `false` stops all analytics for this browser and remembers it; `true` resumes. */
export const setTrackingAllowed = (allowed: boolean): void => (allowed ? started?.optIn() : started?.optOut());

/** Tests only: forget the started client. */
export const resetKitForTests = (): void => {
  if (typeof window !== "undefined" && typeof window.removeEventListener === "function")
    window.removeEventListener(SUPPORT_CHAT_OPENED, onChatOpened);
  started = null;
  devLog = false;
};
