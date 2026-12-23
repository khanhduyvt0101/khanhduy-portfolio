import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { validateCatalogue } from "./catalogue.ts";
import { knownNames, unknownNativeNames, unknownTrackCalls } from "./catalogue-check.ts";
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
  expect(ignore.messages).toEqual(
    expect.arrayContaining(["ResizeObserver loop", "Script error.", "Object Not Found Matching Id:"]),
  );
  expect(ignore.frameUrlPrefixes).toEqual(expect.arrayContaining(["chrome-extension://", "moz-extension://"]));
});

test("native scans distinguish event names from keys, codes and non-event switches", () => {
  const known = knownNames({
    schema: 1,
    product: "acme",
    events: { scan_finished: { q: "Scans?", props: { pages_count: "number" } } },
  });
  const files = [
    {
      path: "Events.swift",
      text: `enum Ev: String { case ok = "scan_finished"; case odd = "share_opened" }
var name: String {
  switch self {
    case .a: "scan_started"
    case .b: return "scan_failed"
  }
}
var code: String { switch self { case .a: "signal_11" } }
let props = ["is_first" : .bool(x), "plan": .string("pro_yearly"), "code": .init("signal_11")]
track("pages_count")
capture("invite_sent", properties: ["status_code": "bad_code"])
enum AppScreen: String { case detail = "item_detail" }
var eventName: String { return "item_viewed" }`,
    },
    {
      path: "Analytics.kt",
      text: `enum class Event { OPEN("file_opened"), NewFile("file_created") }
const val DONE = "file_saved"
data object Closed : AnalyticsEvent(
  "file_closed", mapOf("is_first" to "first_visit"))
"file_deleted" -> reset()
// track("ignored_comment")
log("file_shared", "pro_yearly")`,
    },
    {
      path: "telemetry.py",
      text: `class Event(Enum):
    SENT = 'mail_sent'
    def props(self):
        plan = "pro_yearly"
        return {"first_seen": "signal_11"}
track('mail_read')`,
    },
  ];
  expect(unknownNativeNames(files, known).map(({ line, name }) => [line, name])).toEqual([
    [1, "share_opened"],
    [4, "scan_started"],
    [5, "scan_failed"],
    [11, "invite_sent"],
    [13, "item_viewed"],
    [1, "file_opened"],
    [1, "file_created"],
    [2, "file_saved"],
    [4, "file_closed"],
    [5, "file_deleted"],
    [7, "file_shared"],
    [2, "mail_sent"],
    [6, "mail_read"],
  ]);
  expect(unknownTrackCalls([{ path: "events.ts", text: 'track("pages_count")' }], known)).toHaveLength(1);
});
