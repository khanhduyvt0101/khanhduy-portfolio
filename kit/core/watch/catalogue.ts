/**
 * Validation of a product event catalogue (`telemetry/events.json`, schema `events.schema.json`; rules: tracking.md).
 * No dependencies, so the same check runs in the kit, in a product gate and in `kit events check`. Returns the
 * problems found (empty = valid).
 */
import coreEvents from "./core-events.json";

export type PropType = "string" | "number" | "boolean" | string[];
export interface CatalogueEvent {
  /** The question the event answers. No question, no event. */
  q: string;
  layer?: "client" | "server" | "webhook" | "job";
  props?: Record<string, PropType>;
  since?: string;
  deprecated?: string;
}
export interface Catalogue {
  schema: 1;
  product: string;
  funnel?: string[];
  activation?: { event: string; within_days: number };
  active_events?: string[];
  events: Record<string, CatalogueEvent>;
  /** Event names sent by deterministic code only (never user activity), on top of the core list. */
  machine?: string[];
  legacy?: Record<string, string | { to: string; set?: Record<string, string | number | boolean> }>;
}

export const FUNNEL_STEPS = ["visit", "signup", "activation", "trial", "checkout", "purchase"] as const;
export const CORE_EVENTS: readonly string[] = Object.keys(coreEvents.events);
export const MACHINE_EVENTS: readonly string[] = coreEvents.machine;
/** Id properties that would carry a person's name instead of a pseudonymous id. */
const ID_PROPS_FORBIDDEN = ["username", "handle", "shop_domain", "user_name"];
const SNAKE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
const PRODUCT = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_PROPS = 12;
const LAYERS = ["client", "server", "webhook", "job"];

/** Problems of a catalogue; `[]` when it follows the rules. */
export function validateCatalogue(value: unknown): string[] {
  const problems: string[] = [];
  const c = value as Partial<Catalogue> | null;
  if (!c || typeof c !== "object") return ["catalogue is not an object"];
  if (c.schema !== 1) problems.push("schema must be 1");
  if (typeof c.product !== "string" || !PRODUCT.test(c.product)) problems.push("product must be the fleet id");
  const events = c.events && typeof c.events === "object" ? c.events : {};
  if (!c.events || typeof c.events !== "object") problems.push("events must be an object");
  const known = new Set([...CORE_EVENTS, ...Object.keys(events)]);
  for (const step of c.funnel ?? [])
    if (!(FUNNEL_STEPS as readonly string[]).includes(step)) problems.push(`funnel step "${step}" is unknown`);
  if (!c.activation) problems.push("activation {event, within_days} is required");
  else {
    if (!known.has(c.activation.event))
      problems.push(`activation event "${c.activation.event}" is not in the catalogue`);
    if (!(Number.isInteger(c.activation.within_days) && c.activation.within_days > 0))
      problems.push("activation.within_days must be a positive integer");
  }
  for (const name of c.active_events ?? [])
    if (!known.has(name)) problems.push(`active event "${name}" is not in the catalogue`);
  for (const [name, event] of Object.entries(events)) {
    const at = `event "${name}"`;
    if (CORE_EVENTS.includes(name)) problems.push(`${at} is a core event: it is implied, do not redeclare it`);
    if (!SNAKE.test(name)) problems.push(`${at}: names are snake_case object_action (no Title Case, dots or spaces)`);
    if (name.endsWith("_clicked") && known.has(name.slice(0, -2)))
      problems.push(`${at}: _click and _clicked both exist`);
    if (name === "page_view") problems.push(`${at}: duplicate of the core page_viewed`);
    if (!event || typeof event.q !== "string" || event.q.trim() === "")
      problems.push(`${at}: q (its question) is required`);
    if (event?.layer !== undefined && !LAYERS.includes(event.layer))
      problems.push(`${at}: layer is one of ${LAYERS.join(", ")}`);
    const props = event?.props ?? {};
    if (Object.keys(props).length > MAX_PROPS) problems.push(`${at}: more than ${MAX_PROPS} properties`);
    for (const [key, type] of Object.entries(props)) {
      if (!SNAKE.test(key)) problems.push(`${at}: property "${key}" is not snake_case`);
      if (coreEvents.blockedProps.includes(key) || ID_PROPS_FORBIDDEN.includes(key))
        problems.push(`${at}: property "${key}" is personal data or free text`);
      const okType =
        type === "string" ||
        type === "number" ||
        type === "boolean" ||
        (Array.isArray(type) && type.length > 0 && type.every((v) => typeof v === "string" && v.length <= 64));
      if (!okType) problems.push(`${at}: property "${key}" type is "string", "number", "boolean" or a list of codes`);
      if (/(amount|price|revenue)$/.test(key)) problems.push(`${at}: money is integer amount_cents plus currency`);
    }
  }
  for (const name of c.machine ?? [])
    if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?$/.test(name))
      problems.push(`machine name "${name}" is not system.object_action`);
  for (const [from, to] of Object.entries(c.legacy ?? {})) {
    const target = typeof to === "string" ? to : to?.to;
    if (typeof target !== "string" || !known.has(target)) problems.push(`legacy "${from}" maps to an unknown event`);
  }
  return problems;
}
