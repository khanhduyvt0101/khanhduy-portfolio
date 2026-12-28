/**
 * Always on, no consent prompt; GPC / Do Not Track / the opt-out switch are the self-serve opt-out (tracking.md):
 * on by default with no prompt; with a privacy signal or a stored opt-out the SDK writes no storage and no cookie,
 * loads no recorder and sends no event, but still reports errors (without a stored id). A browser signal wins over a
 * stored opt-in. Each scenario runs in its own process (`browser-privacy.fixture.ts`, a fake page).
 */
import { expect, setSystemTime, test } from "bun:test";
import { join } from "node:path";
import { kitReplayOptions } from "./kit/browser.ts";
import { BrowserWatch } from "./src/browser/index.ts";
import { replayPrivacy, startReplay } from "./src/browser/replay.ts";

type Run = {
  storageWrites: string[];
  cookieWrites: string[];
  afterStart: { storage: string[]; cookies: string[] };
  sent: { type: string; name?: string; value?: string }[];
  beforeSend: string[];
  thrown?: string;
  replayStarted: boolean;
  webVitals: boolean;
  idChanged: boolean;
  allowed: boolean;
};

function run(scenario: string): Run {
  const out = Bun.spawnSync(["bun", join(import.meta.dir, "browser-privacy.fixture.ts")], {
    env: { ...process.env, SCENARIO: scenario, NODE_ENV: "production" },
    stderr: "pipe",
  });
  const line = out.stdout.toString().trim().split("\n").pop() ?? "";
  if (out.exitCode !== 0 || !line.startsWith("{")) throw new Error(`${scenario}: ${out.stderr.toString()}`);
  return JSON.parse(line) as Run;
}

test("on by default with no prompt: id stored, events and replay (named profile) start", () => {
  const r = run("plain");
  expect(r.allowed).toBe(true);
  expect(r.storageWrites.some((w) => w.startsWith("local:wt_"))).toBe(true);
  expect(r.sent.filter((s) => s.type === "event").map((s) => s.name)).toEqual(["$pageview", "export_finished"]);
  expect(r.sent.some((s) => s.type === "error")).toBe(true);
  expect(r.replayStarted).toBe(true);
});

for (const scenario of ["gpc", "gpc-prior-optin", "dnt", "stored-optout"]) {
  test(`${scenario}: no storage write, no cookie, no recorder, no event; errors still sent`, () => {
    const r = run(scenario);
    expect(r.allowed).toBe(false);
    expect(r.storageWrites).toEqual([]);
    expect(r.cookieWrites).toEqual([]);
    expect(r.replayStarted).toBe(false);
    expect(r.sent.filter((s) => s.type === "event")).toEqual([]);
    expect(r.sent.filter((s) => s.type === "error")).toHaveLength(1);
  });
}

test("the opt-out switch drops queued events, stops replay, forgets the stored id and writes nothing more", () => {
  const r = run("optout-at-runtime");
  expect(r.allowed).toBe(false);
  expect(r.storageWrites).toContain("local:-wt_pk_fixture");
  expect(r.cookieWrites).toContain("wt_pk_fixture=");
  expect(r.afterStart).toEqual({ storage: [], cookies: [] });
  // the page view queued before the switch never leaves; the error does, under a fresh in-memory id
  expect(r.sent.map((s) => s.name ?? s.type)).toEqual(["error"]);
  expect(r.idChanged).toBe(true);
  expect(r.replayStarted).toBe(false);
});

test("under GPC the opt-out switch writes nothing either", () => {
  const r = run("gpc-then-optout");
  expect(r.storageWrites).toEqual([]);
  expect(r.cookieWrites).toEqual([]);
});

// Apps tell a dropped connection from a bug by the browser's exact message (/^Load failed$/): the SDK once wrote the host
// into the thrown error, so those filters never matched and every request cut by leaving the page became an issue.
test("a failed fetch: the app and beforeSend see the browser's own message, the report names the host", () => {
  const r = run("failed-fetch");
  expect(r.thrown).toBe("Load failed");
  expect(r.beforeSend).toEqual(["Load failed"]);
  expect(r.sent.filter((s) => s.type === "error").map((s) => s.value)).toEqual(["Load failed (api.kitdemo.test)"]);
});

test("the browser entry disables vitals on browsers without Array.at but still tracks events", () => {
  const legacy = run("no-array-at");
  expect(legacy.webVitals).toBe(false);
  expect(legacy.sent.some((item) => item.name === "export_finished")).toBe(true);
  expect(run("with-array-at").webVitals).toBe(true);
});

test("replay profiles: open is the default (sensitive fields only), mask-all masks everything, block markers survive", () => {
  const open = replayPrivacy({});
  expect(open.maskAllInputs).toBe(false);
  expect(open.maskTextSelector).toBe("[data-watch-mask], [data-watch-mask] *, .ph-mask");
  expect(open.blockSelector).toBe("[data-watch-block], .ph-no-capture");
  const all = replayPrivacy({ profile: "mask-all" });
  expect(all.maskTextSelector).toBe("*");
  expect(all.maskAllInputs).toBe(true);
  expect(all.blockSelector).toContain("[data-watch-block]");
  expect(all.blockSelector).toContain("img");
  expect(all.blockSelector).toContain("audio");
  // a product selector adds to the profile; it never replaces the markers
  const tightened = replayPrivacy({ profile: "open", blockSelector: ".inbox-body", maskTextSelector: ".amount" });
  expect(tightened.maskAllInputs).toBe(false);
  expect(tightened.blockSelector).toBe("[data-watch-block], .ph-no-capture, .inbox-body");
  expect(tightened.maskTextSelector).toBe("[data-watch-mask], [data-watch-mask] *, .ph-mask, .amount");
  expect(replayPrivacy({ profile: "open", maskAllInputs: true }).maskAllInputs).toBe(true);
  // the kit entry always names a profile: no profile (or `true`) means open (fleet rule), mask-all only when named
  expect(kitReplayOptions(true)?.profile).toBe("open");
  expect(kitReplayOptions({ sampleRate: 1 })?.profile).toBe("open");
  expect(kitReplayOptions({ profile: "mask-all" })?.profile).toBe("mask-all");
  expect(kitReplayOptions(false)).toBeUndefined();
});

test("passive replay mutations cannot rotate an idle session, and activity resumes with a new snapshot", async () => {
  const at = Date.UTC(2026, 11, 26, 3);
  setSystemTime(at);
  const watch = new BrowserWatch().init({
    key: "fixture",
    host: "https://watch.example.com",
    persistence: "memory",
    sessionIdleTimeoutSeconds: 60,
  });
  const sent: { seq: number; types: number[]; sid?: string }[] = [];
  watch.client!.enqueue = (item) => {
    const { seq, events } = item.replay as { seq: number; events: { type: number }[] };
    sent.push({ seq, types: events.map((e) => e.type), sid: item.session_id });
  };
  let emit!: (e: { type: number }) => void;
  const record = Object.assign(
    (opts: Record<string, unknown>) => {
      emit = opts.emit as typeof emit;
      emit({ type: 2 });
      return () => {};
    },
    { takeFullSnapshot: () => emit({ type: 2 }) },
  );
  const replay = startReplay(watch, {}, async () => ({ record }));
  try {
    await Promise.resolve();
    const first = sent[0]!.sid;
    emit({ type: 3 }); // buffered while active, but the timer flushes after expiry
    setSystemTime(at + 61_000);
    emit({ type: 3 });
    replay.flush();
    expect(sent).toEqual([
      { seq: 0, types: [2], sid: first },
      { seq: 1, types: [3], sid: first },
    ]);
    setSystemTime(at + 122_000);
    emit({ type: 3 });
    expect(sent).toHaveLength(2);
    const [active] = watch.session(false);
    expect(active).not.toBe(first);
    emit({ type: 3 });
    replay.flush();
    expect(sent.slice(2)).toEqual([
      { seq: 0, types: [2], sid: active },
      { seq: 1, types: [3], sid: active },
    ]);
  } finally {
    replay.stop();
    setSystemTime();
  }
});
