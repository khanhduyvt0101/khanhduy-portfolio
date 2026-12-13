// Source map / artefact uploads under a busy server: retried with backoff on resets, 408/429/5xx, bounded concurrency.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uploadArtifactWithRetry, uploadDir, uploadOrigin } from "./src/sourcemaps.ts";

const noSleep = async () => {};

function mapsDir(n: number) {
  const dir = mkdtempSync(join(tmpdir(), "watch-maps-"));
  for (let i = 0; i < n; i++) {
    const id = `0000000${i}-0000-4000-8000-000000000000`;
    writeFileSync(join(dir, `chunk${i}.js.map`), JSON.stringify({ version: 3, mappings: "", debug_id: id }));
  }
  return dir;
}

test("a connection reset and a 503 are retried; the map is uploaded and deleted after", async () => {
  const dir = mapsDir(1);
  const answers: (() => Promise<Response>)[] = [
    () => Promise.reject(new TypeError("fetch failed: ECONNRESET")),
    async () => new Response("storage busy", { status: 503 }),
    async () => Response.json({ ok: true }),
  ];
  let calls = 0;
  const fetchFake = (async () => answers[calls++]()) as unknown as typeof fetch;
  const lines: string[] = [];
  const r = await uploadDir(dir, {
    url: "https://watch.test",
    token: "t",
    project: "acme",
    release: "acme@1",
    fetch: fetchFake,
    deleteAfter: true,
    log: (s) => lines.push(s),
    retry: { sleep: noSleep },
  });
  expect(r).toEqual({ uploaded: 1, skipped: 0, failed: [], retries: 2 });
  expect(calls).toBe(3);
  expect(existsSync(join(dir, "chunk0.js.map"))).toBe(false);
  expect(lines.filter((l) => l.startsWith("retry ~/chunk0.js.map"))).toHaveLength(2);
  rmSync(dir, { recursive: true, force: true });
});

test("a 4xx answer is final; retries stop after the last delay and the map stays on disk", async () => {
  const dir = mapsDir(2);
  let calls = 0;
  const fetchFake = (async (url: string) => {
    calls++;
    return String(url).includes("00000000-")
      ? new Response("bad token", { status: 401 })
      : new Response("down", { status: 502 });
  }) as unknown as typeof fetch;
  const r = await uploadDir(dir, {
    url: "https://watch.test",
    token: "t",
    project: "acme",
    fetch: fetchFake,
    deleteAfter: true,
    retry: { sleep: noSleep, delaysMs: [1, 1] },
  });
  expect(r.uploaded).toBe(0);
  expect(r.failed.sort()).toEqual(["~/chunk0.js.map: 401 bad token", "~/chunk1.js.map: 502 down"]);
  expect(r.retries).toBe(2);
  expect(calls).toBe(1 + 3);
  expect(existsSync(join(dir, "chunk1.js.map"))).toBe(true);
  rmSync(dir, { recursive: true, force: true });
});

test("uploads run at most `concurrency` at once (default 4)", async () => {
  const dir = mapsDir(10);
  let inFlight = 0;
  let peak = 0;
  const fetchFake = (async () => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
  const opts = { url: "https://watch.test", token: "t", project: "acme", fetch: fetchFake };
  expect((await uploadDir(dir, opts)).uploaded).toBe(10);
  expect(peak).toBe(4);
  peak = 0;
  expect((await uploadDir(dir, { ...opts, concurrency: 2 })).uploaded).toBe(10);
  expect(peak).toBe(2);
  rmSync(dir, { recursive: true, force: true });
});

test("uploadArtifactWithRetry waits the backoff (with jitter) between attempts", async () => {
  const waits: number[] = [];
  let calls = 0;
  const fetchFake = (async () =>
    ++calls < 3 ? new Response("", { status: 429 }) : Response.json({})) as unknown as typeof fetch;
  const r = await uploadArtifactWithRetry(
    {
      url: "https://watch.test",
      token: "t",
      project: "acme",
      fetch: fetchFake,
      retry: { delaysMs: [100, 200], sleep: async (ms) => void waits.push(ms) },
    },
    { kind: "dsym", debug_id: "x" },
    "body",
  );
  expect(r).toMatchObject({ ok: true, retries: 2 });
  expect(waits[0]).toBeGreaterThanOrEqual(100);
  expect(waits[0]).toBeLessThan(150);
  expect(waits[1]).toBeGreaterThanOrEqual(200);
  expect(waits[1]).toBeLessThan(300);
});

test("WATCH_UPLOAD_URL sends artefact uploads to their own origin; reads keep WATCH_URL", async () => {
  expect(uploadOrigin("http://10.0.0.5:3930/", {})).toBe("http://10.0.0.5:3930");
  expect(uploadOrigin("http://10.0.0.5:3930", { WATCH_UPLOAD_URL: "https://ingest.example.test/" })).toBe(
    "https://ingest.example.test",
  );
  const dir = mapsDir(1);
  const seen: string[] = [];
  const fetchFake = (async (url: string) => (
    seen.push(String(url)), Response.json({ ok: true })
  )) as unknown as typeof fetch;
  const before = process.env.WATCH_UPLOAD_URL;
  process.env.WATCH_UPLOAD_URL = "https://ingest.example.test";
  try {
    expect(
      (await uploadDir(dir, { url: "http://10.0.0.5:3930", token: "t", project: "acme", fetch: fetchFake })).uploaded,
    ).toBe(1);
  } finally {
    if (before === undefined) delete process.env.WATCH_UPLOAD_URL;
    else process.env.WATCH_UPLOAD_URL = before;
  }
  expect(seen[0].startsWith("https://ingest.example.test/v1/artifacts?")).toBe(true);
  rmSync(dir, { recursive: true, force: true });
});
