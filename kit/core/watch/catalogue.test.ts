import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { validateCatalogue } from "./catalogue.ts";
import coreEvents from "./core-events.json";
import { CORE_EVENT_NAMES } from "./js/kit/events.ts";

const schema = JSON.parse(readFileSync(join(import.meta.dir, "events.schema.json"), "utf8"));
const ignore = JSON.parse(readFileSync(join(import.meta.dir, "ignore-defaults.json"), "utf8"));

const sample = {
  schema: 1,
  product: "acme",
  funnel: ["visit", "signup", "activation", "checkout", "purchase"],
  activation: { event: "scan_finished", within_days: 7 },
  active_events: ["scan_finished"],
  events: {
    scan_finished: {
      q: "Do people finish a scan?",
      layer: "client",
      props: { pages_count: "number", source: ["camera", "file"] },
      since: "1.4.0",
    },
  },
  machine: ["acme.sync_run"],
  legacy: { "Scan Done": "scan_finished", order_paid: { to: "purchase_completed", set: { kind: "new" } } },
};

test("core-events.json: every core event has its layer and props; the TS mirror has the same names", () => {
  expect(Object.keys(coreEvents.core).sort()).toEqual(Object.keys(coreEvents.events).sort());
  expect(Object.keys(CORE_EVENT_NAMES).sort()).toEqual(Object.keys(coreEvents.events).sort());
  for (const [name, def] of Object.entries(coreEvents.core)) {
    expect(["client", "server", "webhook"]).toContain(def.layer);
    for (const key of def.required) expect(Object.keys(def.props), name).toContain(key);
  }
  for (const money of ["purchase_completed", "subscription_renewed", "purchase_refunded"])
    expect(coreEvents.core[money as keyof typeof coreEvents.core].required).toEqual(
      expect.arrayContaining(["order_id", "amount_cents", "currency"]),
    );
  // machine names are never user events and never core names
  for (const name of coreEvents.machine) expect(Object.keys(coreEvents.events)).not.toContain(name);
});

test("a catalogue that follows the rules is valid", () => {
  expect(validateCatalogue(sample)).toEqual([]);
  expect(schema.required).toEqual(["schema", "product", "activation", "events"]);
  expect(schema.$defs.event.required).toEqual(["q"]);
});

test("the catalogue check finds missing activation, questions, Title Case, personal props and money as floats", () => {
  const bad = {
    ...sample,
    activation: undefined,
    events: {
      "Scan Done": { q: "x" },
      export_finished: { q: "", props: { email: "string", total_amount: "number", Format: "string" } },
      signed_up: { q: "redeclared core event" },
      page_view: { q: "duplicate" },
    },
    legacy: { old: "nowhere" },
  };
  const problems = validateCatalogue(bad).join("\n");
  for (const expected of [
    "activation {event, within_days} is required",
    'event "Scan Done": names are snake_case',
    'event "export_finished": q (its question) is required',
    'property "email" is personal data',
    "money is integer amount_cents",
    'property "Format" is not snake_case',
    'event "signed_up" is a core event',
    'event "page_view": duplicate of the core page_viewed',
    'legacy "old" maps to an unknown event',
  ])
    expect(problems).toContain(expected);
});

test("ignore-defaults.json lists the browser noise every wrapper drops", () => {
  expect(ignore.messages).toEqual(expect.arrayContaining(["ResizeObserver loop", "Script error."]));
  expect(ignore.frameUrlPrefixes).toEqual(expect.arrayContaining(["chrome-extension://", "moz-extension://"]));
});
