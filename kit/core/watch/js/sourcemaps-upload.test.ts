// Source map / artefact uploads under a busy server: retried with backoff on resets, 408/429/5xx, bounded concurrency.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectMaps, flushPending, listPending, shipSourceMaps, testTarget } from "./src/bundle.ts";
import { main } from "./src/cli.ts";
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

// ---- one request per release (bundle.ts): the shared uploader of every release script

/** A Watch with the bundle route; `down` answers 503 (a restart), `stored` = what it has. */
function fakeWatch() {
  const stored = new Map<string, number>();
  const w = {
    down: false,
    posts: 0,
    stored,
    fetch: (async (url: string, init?: RequestInit) => {
      if (w.down) return new Response("origin draining, retry later", { status: 503 });
      if (init?.method === "POST") {
        w.posts++;
        const sha = new Headers(init.headers).get("x-watch-sha256") ?? "";
        const n = (JSON.parse(new TextDecoder().decode(Bun.gunzipSync(init.body as Uint8Array))) as { maps: unknown[] })
          .maps.length;
        stored.set(sha, n);
        return Response.json({ ok: true, count: n, sha256: sha });
      }
      return Response.json([...stored].map(([sha256, count]) => ({ sha256, count })));
    }) as unknown as typeof fetch,
  };
  return w;
}
function scratch() {
  const root = mkdtempSync(join(tmpdir(), "watch-spool-"));
  const hooks = join(root, "hooks");
  mkdirSync(hooks);
  writeFileSync(join(hooks, "10-log"), `#!/bin/sh\necho "$1 $2 $3" >> "${join(root, "hook.log")}"\n`, { mode: 0o755 });
  return {
    root,
    e: { WATCH_SPOOL_DIR: join(root, "spool"), WATCH_UPLOAD_HOOKS_DIR: hooks },
    hookLog: () => (existsSync(join(root, "hook.log")) ? readFileSync(join(root, "hook.log"), "utf8") : ""),
  };
}
const opts = (w: ReturnType<typeof fakeWatch>) => ({
  url: "https://watch.test",
  token: "t",
  project: "acme",
  release: "acme@2",
  fetch: w.fetch,
  sleep: noSleep,
  log: () => {},
});

test("a release's maps go in one verified request (nothing queued, no hook)", async () => {
  const dir = mapsDir(40);
  const w = fakeWatch();
  const s = scratch();
  const { files, paths } = collectMaps(dir);
  const r = await shipSourceMaps(files, { ...opts(w), deleteAfter: true, paths }, s.e);
  expect(r).toMatchObject({ ok: true, maps: 40, parts: 1 });
  expect(w.posts).toBe(1);
  expect(existsSync(join(dir, "chunk0.js.map"))).toBe(false);
  expect(listPending(undefined, s.e)).toEqual([]);
  expect(s.hookLog()).toBe("");
});

test("Watch down for the whole window: the release goes on, maps queued, owner hook told; the hourly flush heals it", async () => {
  const dir = mapsDir(3);
  const w = fakeWatch();
  w.down = true;
  const s = scratch();
  let t = 0;
  const clock = {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
  const { files, paths } = collectMaps(dir);
  const r = await shipSourceMaps(files, { ...opts(w), ...clock, deleteAfter: true, paths }, s.e);
  expect(r.ok).toBe(false);
  expect(r.queued).toBeTruthy();
  expect(t).toBeGreaterThan(120_000); // retried ~2.5 min (a restart is ~1 min) before giving up
  expect(existsSync(join(dir, "chunk0.js.map"))).toBe(false); // never published, kept in the spool
  expect(listPending("acme", s.e)).toHaveLength(1);
  expect(s.hookLog()).toBe("failed acme acme@2\n");
  // a second build dir of the same release (server maps) queues next to it, not over it
  await shipSourceMaps(collectMaps(mapsDir(1)).files, { ...opts(w), ...clock }, s.e);
  expect(listPending("acme", s.e)).toHaveLength(2);
  w.down = false;
  expect(
    await flushPending({ url: "https://watch.test", token: "host-ci", fetch: w.fetch, sleep: noSleep }, s.e),
  ).toEqual({ sent: 2, left: 0, expired: 0 });
  expect([...w.stored.values()].sort()).toEqual([1, 3]);
  expect(listPending(undefined, s.e)).toEqual([]);
  expect(s.hookLog()).toBe("failed acme acme@2\nfailed acme acme@2\nhealed acme acme@2\n");
});

test("watch sourcemaps upload: exit 0 with a warning when Watch is unreachable (a release never waits on its maps)", async () => {
  const dir = mapsDir(2);
  const s = scratch();
  const keep = { ...process.env };
  Object.assign(process.env, s.e, {
    WATCH_URL: "http://127.0.0.1:9",
    WATCH_TOKEN: "t",
    WATCH_PROJECT: "acme",
    WATCH_UPLOAD_URL: "",
  });
  const lines: string[] = [];
  try {
    const args = ["sourcemaps", "upload", dir, "--release", "acme@3"];
    // no retry window in the test (a closed port answers at once; real runs retry ~2.5 min)
    process.env.WATCH_BUNDLE_BUDGET_MS = "1";
    expect(await main(args, (l) => lines.push(l))).toBe(0);
    expect(lines.some((l) => l.startsWith("WARNING: source map upload failed for acme@3"))).toBe(true);
    expect(await main([...args, "--strict"], () => {})).toBe(1);
  } finally {
    process.env = keep;
  }
  expect(s.hookLog().split("\n").filter(Boolean)).toEqual(["failed acme acme@3", "failed acme acme@3"]);
});

test("a loopback upload origin (a product test's fake Watch) queues nothing and tells no one by default", () => {
  expect(testTarget("http://127.0.0.1:9", {})).toBe(true);
  expect(testTarget("http://localhost:3930", {})).toBe(true);
  expect(testTarget("http://127.0.0.1:9", { WATCH_SPOOL_DIR: "/x" })).toBe(false);
  expect(testTarget("http://watch.internal:3930", {})).toBe(false);
  expect(testTarget("http://127.0.0.1:3930", { WATCH_UPLOAD_URL: "https://watch-in.example.com" })).toBe(false);
});
