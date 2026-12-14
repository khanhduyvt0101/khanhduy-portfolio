import { expect, test } from "vitest";
import { isStale, parseStatus, readStatus, releasesDetail, releasesLabel, STALE_AFTER_MS } from "~/lib/status.ts";
import { miniApps } from "~/components/mini/apps.ts";
import { dayPartAt, windowPartAt } from "~/components/mini/layout.ts";
import { liveLine } from "~/components/mini/sections.tsx";

/**
 * Essential flow (data honesty): the desk shows only what the Mac mini reported. A malformed or missing value is
 * "no data", old data is marked stale, and KV failures never break the page.
 */
const good = {
  updatedAt: "2026-12-13T16:59:00Z",
  uptimeDays: 3,
  releasesThisMonth: 2,
  apps: [
    { id: "kd-01", status: "up", version: "1.5.0", lastRelease: "2026-11-16T18:20:58Z" },
    { id: "kd-07", status: "beta", version: "0.0.2", lastRelease: "not a date" },
    { id: "kd-99", status: "up" },
    { id: "kd-02", status: "exploded" },
  ],
  log: [
    { id: "kd-01", version: "1.5.0", date: "2026-11-16T18:20:58Z" },
    { id: "x", date: "2026-11-16" },
  ],
};

test("a status document keeps known apps and valid fields only", () => {
  const status = parseStatus(good);
  expect(status?.apps.map((a) => a.id)).toEqual(["kd-01", "kd-07"]);
  expect(status?.apps[1]?.lastRelease).toBe("");
  expect(status?.log).toHaveLength(1);
  expect(parseStatus({ apps: [] })).toBeNull();
  expect(parseStatus("nope")).toBeNull();
  expect(parseStatus({ ...good, uptimeDays: -4 })?.uptimeDays).toBe(0);
});

test("web deploys and this site's own deploys are postmarks too, so the log matches the release count", () => {
  const status = parseStatus({
    ...good,
    log: [
      { id: "kd-00", version: "", date: "2026-12-13T16:53:42Z", kind: "web" },
      { id: "kd-04", version: "0.1.3", date: "2026-12-13T14:35:47Z", kind: "web" },
      { id: "kd-01", version: "1.5.0", date: "2026-11-16T18:20:58Z", kind: "nonsense" },
    ],
  });
  expect(status?.log.map((e) => `${e.id}:${e.kind}`)).toEqual(["kd-00:web", "kd-04:web", "kd-01:app"]);
  expect(parseStatus(good)?.apps.some((a) => a.id === "kd-00")).toBe(false);
});

test("data older than 24 hours, or none at all, is stale", () => {
  const status = parseStatus(good);
  const at = Date.parse(good.updatedAt);
  expect(isStale(status, at + 60_000)).toBe(false);
  expect(isStale(status, at + STALE_AFTER_MS + 1)).toBe(true);
  expect(isStale(null, at)).toBe(true);
});

test("KV is read with the 60 s edge cache and a failing read is no data", async () => {
  const calls: unknown[] = [];
  const kv = {
    get: async (key: string, options: unknown) => {
      calls.push([key, options]);
      return good;
    },
  };
  expect((await readStatus(kv))?.uptimeDays).toBe(3);
  expect(calls[0]).toEqual(["status:v1", { type: "json", cacheTtl: 60 }]);
  expect(await readStatus({ get: async () => Promise.reject(new Error("down")) })).toBeNull();
  expect(await readStatus(undefined)).toBeNull();
});

test("the window follows Saigon time", () => {
  expect(dayPartAt(Date.parse("2026-12-13T14:00:00Z"))).toBe("night"); // 21:00 ICT
  expect(dayPartAt(Date.parse("2026-12-13T22:30:00Z"))).toBe("dawn"); // 05:30
  expect(dayPartAt(Date.parse("2026-12-14T05:00:00Z"))).toBe("day"); // 12:00
  expect(dayPartAt(Date.parse("2026-12-14T10:30:00Z"))).toBe("dusk"); // 17:30
  // The desk is a night scene: daytime hours show the rainy night city, dawn and dusk keep their skies.
  expect(windowPartAt(Date.parse("2026-12-14T05:00:00Z"))).toBe("night"); // 12:00
  expect(windowPartAt(Date.parse("2026-12-14T10:30:00Z"))).toBe("dusk"); // 17:30
});

test("an app card shows only what the Mac mini reported, and says when it is old", () => {
  const status = parseStatus(good);
  const lofi = miniApps.find((a) => a.id === "kd-01");
  const cue = miniApps.find((a) => a.id === "kd-03");
  if (!status || !lofi || !cue) throw new Error("fixture");
  const fresh = Date.parse(good.updatedAt) + 60_000;
  expect(liveLine(lofi, { status, now: fresh })).toEqual({ tone: "up", text: "Live · v1.5.0 · updated 17 Nov 2026" });
  expect(liveLine(cue, { status, now: fresh }).tone).toBe("none");
  expect(liveLine(lofi, { status: null, now: fresh }).text).toBe("Live status unavailable");
  const old = liveLine(lofi, { status, now: fresh + STALE_AFTER_MS });
  expect(old.tone).toBe("none");
  expect(old.text).toMatch(/^Last report /);
});

test("the release count is labelled with its month and where it comes from", () => {
  const status = parseStatus({
    ...good,
    releasesThisMonth: 8,
    releasesMonth: "2026-12",
    releasesBreakdown: { apps: 0, web: 8, appStore: 0 },
  });
  expect(status && releasesLabel(status)).toBe("8 releases shipped in Dec");
  expect(status && releasesDetail(status)).toBe("8 web deploys");
  // Older pushes without the month: the month of updatedAt in Saigon (17:00Z on 30 Nov is 00:00 on 1 Dec).
  const legacy = parseStatus({ ...good, updatedAt: "2026-11-30T17:00:00Z", releasesThisMonth: 1 });
  expect(legacy?.releasesMonth).toBe("2026-12");
  expect(legacy && releasesLabel(legacy)).toBe("1 release shipped in Dec");
  expect(legacy && releasesDetail(legacy)).toBe("");
});
