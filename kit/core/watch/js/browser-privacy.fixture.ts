/**
 * Runs the browser SDK through the kit entry in a fake page (one scenario per process, so the SDK's module-level DOM
 * check sees the fake window) and prints what it stored and sent. Used by `browser-privacy.test.ts`.
 * Scenario (env `SCENARIO`): `plain`, `gpc`, `gpc-prior-optin`, `dnt`, `stored-optout`, `optout-at-runtime`, `failed-fetch`.
 */
export {};

const scenario = process.env.SCENARIO ?? "plain";
const storageWrites: string[] = [];
const cookieWrites: string[] = [];
type SentItem = { type: string; name?: string; distinct_id?: unknown; exception?: { values: { value: string }[] } };
const sent: (Omit<SentItem, "exception"> & { value?: string })[] = [];
const beforeSend: string[] = [];

function fakeStorage(label: string, initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageWrites.push(`${label}:${k}`);
      data.set(k, String(v));
    },
    removeItem: (k: string) => {
      storageWrites.push(`${label}:-${k}`);
      data.delete(k);
    },
    clear: () => data.clear(),
  } as Storage;
}

const KEY = "pk_fixture";
const ckey = `wt_${KEY}`;
const local: Record<string, string> = {};
if (scenario === "gpc-prior-optin") local[`${ckey}_consent`] = "1";
if (scenario === "stored-optout") local[`${ckey}_consent`] = "0";

let cookieJar = "";
const listeners = new EventTarget();
const g = globalThis as Record<string, unknown>;
const pageOrigin = "https://kitdemo.test";
g.window = globalThis;
g.location = {
  href: `${pageOrigin}/pricing`,
  origin: pageOrigin,
  hostname: "kitdemo.test",
  protocol: "https:",
  pathname: "/pricing",
  search: "",
  hash: "",
  host: "kitdemo.test",
};
g.document = {
  get cookie() {
    return cookieJar;
  },
  set cookie(v: string) {
    cookieWrites.push(v.split(";")[0] ?? v);
    cookieJar = v.split(";")[0] ?? "";
  },
  referrer: "",
  visibilityState: "visible",
  title: "fixture",
  addEventListener: () => {},
  removeEventListener: () => {},
  querySelectorAll: () => [],
  documentElement: { scrollHeight: 0, clientHeight: 0 },
  body: { scrollHeight: 0 },
};
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    userAgent: "fixture",
    language: "en",
    doNotTrack: scenario === "dnt" ? "1" : null,
    globalPrivacyControl: scenario.startsWith("gpc") ? true : undefined,
    sendBeacon: () => true,
  },
});
g.localStorage = fakeStorage("local", local);
g.sessionStorage = fakeStorage("session");
g.history = { pushState() {}, replaceState() {}, state: null };
g.innerWidth = 1024;
g.innerHeight = 768;
g.screen = { width: 1024, height: 768 };
g.addEventListener = listeners.addEventListener.bind(listeners);
g.removeEventListener = listeners.removeEventListener.bind(listeners);
g.fetch = async (url: string, init?: { body?: unknown }) => {
  if (url.startsWith("https://api.")) throw new TypeError("Load failed");
  try {
    const body = typeof init?.body === "string" ? init.body : new TextDecoder().decode(init?.body as Uint8Array);
    for (const it of (JSON.parse(body) as { items: SentItem[] }).items)
      sent.push({
        type: it.type,
        name: it.name,
        distinct_id: it.distinct_id,
        value: it.exception?.values[(it.exception?.values.length ?? 0) - 1]?.value,
      });
  } catch {
    // gzip or another body: not needed here (CompressionStream is removed below)
  }
  return new Response("{}", { status: 200 });
};
g.CompressionStream = undefined;
if (scenario === "no-array-at") Reflect.deleteProperty(Array.prototype, "at");

const kit = await import("./kit/browser.ts");
const { watch } = await import("@kit/watch/browser");
kit.initKit({
  productId: "kitdemo",
  key: KEY,
  host: "https://watch-in.kitdemo.test",
  release: "kitdemo-website@0123456789ab",
  environment: "production",
  productionOrigins: [pageOrigin],
  replay: { profile: "open" },
  sdk: {
    webVitals: scenario === "no-array-at" || scenario === "with-array-at",
    heatmaps: false,
    autocapture: false,
    beforeSend: (event) => {
      const values = event.exception?.values ?? [];
      beforeSend.push(values[values.length - 1]?.value ?? "");
      return event;
    },
  },
});
const idBefore = watch.get_distinct_id();
if (scenario === "optout-at-runtime" || scenario === "gpc-then-optout") kit.setTrackingAllowed(false);
const idChanged = watch.get_distinct_id() !== idBefore;
const before = { storage: storageWrites.length, cookies: cookieWrites.length };
kit.track("export_finished", { format: "pdf" });
let thrown: string | undefined;
if (scenario === "failed-fetch") {
  const error = await fetch("https://api.kitdemo.test/rpc/start").catch((e: unknown) => e);
  thrown = (error as Error).message;
  kit.captureHandled(error, { where: "fixture" });
} else kit.captureHandled(new Error("boom"), { where: "fixture" });
await Bun.sleep(30);
await watch.flush(500);
const w = watch as unknown as { replay?: unknown };
console.log(
  JSON.stringify({
    storageWrites,
    cookieWrites,
    afterStart: { storage: storageWrites.slice(before.storage), cookies: cookieWrites.slice(before.cookies) },
    sent,
    beforeSend,
    thrown,
    replayStarted: w.replay !== undefined,
    webVitals: watch.opts.webVitals,
    idChanged,
    allowed: kit.isTrackingAllowed(),
  }),
);
process.exit(0);
