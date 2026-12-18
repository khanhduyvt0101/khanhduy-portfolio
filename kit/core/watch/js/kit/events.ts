/**
 * Typed product events. `CoreEvents` are the events every platform emits with the same names
 * (`../../core-events.json` is the single list; Swift, Kotlin and Python mirror it). A product extends it in its
 * own catalogue and types `track` from it, so a wrong name or property fails typecheck:
 *
 *   export interface Events extends CoreEvents { export_finished: { format: "pdf" | "csv"; pages: number } }
 *   export const track: Track<Events> = kitTrack;   // kitTrack: `track` of kit/worker, kit/browser or kit/node
 */
export type EventValue = string | number | boolean | null | undefined;
export type EventProps = Record<string, EventValue>;

/** Fields of one touch on an event (web pack `util/lib/attribution.ts`, `tracking.md` rule 11). */
type TouchField =
  | "channel"
  | "medium"
  | "campaign"
  | "content"
  | "term"
  | "ref"
  | "referrer"
  | "landing"
  | "click"
  | "go";
/**
 * First and last touch of the person: `first_touch_<field>` / `last_touch_<field>` (short codes, referrer host +
 * path, landing path, click id type; never a click id value) and `<which>_touch_at` (epoch seconds).
 */
export type TouchProps = { [K in `${"first" | "last"}_touch_${TouchField}`]?: string } & {
  first_touch_at?: number;
  last_touch_at?: number;
};
/** The first version's name of `TouchProps`. */
export type FirstTouchProps = TouchProps;

export interface CoreEvents {
  /** A native app or a bot process started. Native SDKs send it themselves. */
  app_opened: {};
  /** A page was shown. The browser SDK sends it itself on every navigation. */
  page_viewed: { path?: string };
  signed_up: { method: string } & TouchProps;
  signed_in: { method: string };
  /** A trial began (payment webhook; products with trials only). */
  trial_started: { plan: string };
  checkout_started: { plan: string } & TouchProps;
  /**
   * The first payment only (payment webhook, uuid = `moneyUuid`). `kind`: new, trial_conversion, one_time, upgrade,
   * usage. `time_to_buy_s`: first touch -> payment; `signup_to_buy_s`: sign-up -> payment (seconds).
   */
  purchase_completed: {
    plan: string;
    amount_cents: number;
    currency: string;
    order_id?: string;
    kind?: "new" | "trial_conversion" | "one_time" | "upgrade" | "usage";
    provider?: string;
    time_to_buy_s?: number;
    signup_to_buy_s?: number;
  } & TouchProps;
  /** A paid period after the first payment (payment webhook, uuid = `moneyUuid`). */
  subscription_renewed: { order_id: string; amount_cents: number; currency: string; plan?: string };
  /** Money back on an order, full or partial: this refund's amount (payment webhook, uuid = `moneyUuid`). */
  purchase_refunded: { order_id: string; amount_cents: number; currency: string };
  /** Auto-renew turned off (cancel intent); `reason` is a code. */
  subscription_cancelled: { plan: string; reason?: string };
  /** Paid access ended (churn). */
  subscription_ended: { plan: string; reason: "cancelled" | "payment_failed" | "refunded" };
  /** Free text is allowed here only: it goes through the feedback helper, which caps it. */
  feedback_sent: { kind: string; rating?: number; reason?: string; surface?: string };
}

/** Friendly name -> name on the wire (`$` names are the ones the server treats specially). */
export const CORE_EVENT_NAMES: Record<keyof CoreEvents, string> = {
  app_opened: "Application Opened",
  page_viewed: "$pageview",
  signed_up: "signed_up",
  signed_in: "signed_in",
  trial_started: "trial_started",
  checkout_started: "checkout_started",
  purchase_completed: "purchase_completed",
  subscription_renewed: "subscription_renewed",
  purchase_refunded: "purchase_refunded",
  subscription_cancelled: "subscription_cancelled",
  subscription_ended: "subscription_ended",
  feedback_sent: "$feedback",
};

/** Property keys that never leave the app: personal data and free-text user input. */
export const BLOCKED_PROPS: readonly string[] = [
  "email",
  "e_mail",
  "mail",
  "name",
  "first_name",
  "last_name",
  "full_name",
  "username",
  "phone",
  "address",
  "ip",
  "password",
  "token",
  "secret",
  "text",
  "message",
  "query",
  "prompt",
  "content",
  "body",
  "comment",
  "note",
  "input",
];

/**
 * `track("name", props, distinctId?, uuid?)`, typed from an event catalogue. Props are optional when none is required.
 * `uuid` only for a fact with a stable provider id (a payment, a refund: `moneyUuid`), so a retried delivery is stored
 * once. The Worker and Node entries send it; the browser entry ignores it (money facts are server facts).
 */
export type Track<E> = <K extends keyof E & string>(
  name: K,
  ...rest: {} extends E[K]
    ? [props?: E[K], distinctId?: string, uuid?: string]
    : [props: E[K], distinctId?: string, uuid?: string]
) => void;

/**
 * The event uuid of a money fact (tracking.md rule 3): a hash of product, provider, fact and the provider's
 * transaction or refund id, shaped as a UUID. A payment delivered twice (or two deliveries naming the same payment)
 * gives the same uuid, so Watch stores the fact once.
 */
export async function moneyUuid(product: string, provider: string, fact: string, providerId: string): Promise<string> {
  const data = new TextEncoder().encode(`${product}:${provider}:${fact}:${providerId}`);
  const hex = [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const variant = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The untyped `track` each runtime entry exports; assign it to a `Track<Events>` in the product. */
export type KitTrack = (name: string, props?: EventProps, distinctId?: string, uuid?: string) => void;

export const wireName = (name: string): string => (CORE_EVENT_NAMES as Record<string, string>)[name] ?? name;

const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;

/** Drops blocked keys, values that hold an email address and strings over 200 characters. Returns what is left. */
export function scrubProps(props: EventProps | undefined, onDrop?: (key: string) => void): EventProps {
  const out: EventProps = {};
  for (const [key, value] of Object.entries(props ?? {})) {
    const bad =
      BLOCKED_PROPS.includes(key.toLowerCase()) ||
      (typeof value === "string" && (value.length > 200 || EMAIL.test(value)));
    if (bad) onDrop?.(key);
    else if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * Person properties (`$set` / `$set_once`) through the same rule as event properties (tracking.md rule 5): no email,
 * name, phone or free text on a person. `undefined` stays `undefined`.
 */
export function scrubPerson(person: Record<string, unknown> | undefined): EventProps | undefined {
  return person && scrubProps(person as EventProps);
}

/** What a handled error carries besides release, environment, product and user (added by the wrapper). */
export type ErrorContext = { where: string } & Record<string, string | number | boolean | undefined>;

/** Shared body of every runtime's `track`: map the name, scrub, send or (development) print. */
export function trackWith(
  state: { enabled: boolean; devLog: boolean },
  send: (wire: string, props: EventProps, distinctId?: string, uuid?: string) => void,
): KitTrack {
  return (name, props, distinctId, uuid) => {
    const clean = scrubProps(props, (key) => {
      if (state.devLog) console.warn(`[watch] dropped property "${key}" of ${name}: personal data or free text`);
    });
    if (state.enabled) send(wireName(name), clean, distinctId, uuid);
    else if (state.devLog) console.debug(`[watch off] event ${name}`, clean);
  };
}

/** Shared body of `captureHandled`: report, or (development) print. Never throws. */
export function handledWith(
  state: { enabled: boolean; devLog: boolean },
  send: (error: unknown, tags: Record<string, string>) => void,
): (error: unknown, context: ErrorContext) => void {
  return (error, context) => {
    const tags: Record<string, string> = { handled: "true" };
    for (const [key, value] of Object.entries(context)) if (value !== undefined) tags[key] = String(value);
    try {
      if (state.enabled) send(error, tags);
      else if (state.devLog) console.error(`[watch off] error at ${context.where}:`, error);
    } catch {
      // telemetry must never break the caller
    }
  };
}

/** `withCapture(captureHandled, context, fn)`: runs `fn`; a thrown error is reported once and rethrown. */
export async function runCaptured<T>(
  report: (error: unknown, context: ErrorContext) => void,
  context: ErrorContext,
  fn: () => T | Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    report(error, context);
    throw error;
  }
}
