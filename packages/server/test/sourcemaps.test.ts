import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, test } from "vitest";
import {
  collectSourceMaps,
  reportReleaseWarning,
  type SourceMapFile,
  uploadSourceMaps,
} from "~/scripts/lib/sourcemaps.ts";
import { fakeIngest } from "./support/fake-ingest.ts";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/**
 * A stand-in for watch's artifact upload. `answers[name]` is the list of answers for that map, one per attempt:
 * a status code, or "reset" to drop the connection without an answer (ECONNRESET on the deploy machine).
 */
async function fakeWatch(answers: Record<string, (number | "reset")[]>, delayMs = 0) {
  const attempts: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const server = createServer((request, response) => {
    const name = new URL(request.url ?? "", "http://x").searchParams.get("name") ?? "";
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      attempts.push(name);
      gunzipSync(Buffer.concat(chunks)); // the body is a gzipped map
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      inFlight--;
      const answer = answers[name]?.shift() ?? 200;
      if (answer === "reset") request.socket.destroy();
      else response.writeHead(answer, { "content-type": "application/json" }).end(answer === 200 ? "{}" : "nope");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => server.close(resolve)));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    attempts,
    maxInFlight: () => maxInFlight,
  };
}

const map = (name: string): SourceMapFile => ({ name, debugId: undefined, text: '{"version":3,"mappings":""}' });
const noPause = { sleep: async () => {}, log: () => {} };

test("source maps upload several at a time; a reset or a 5xx is retried, a 4xx is not; it never throws", async () => {
  const watch = await fakeWatch(
    { "~/a.js.map": ["reset", 200], "~/b.js.map": [503, 502, 200], "~/c.js.map": [400] },
    30,
  );
  const files = ["~/a.js.map", "~/b.js.map", "~/c.js.map", "~/d.js.map", "~/e.js.map", "~/f.js.map"].map(map);
  const result = await uploadSourceMaps(files, "abc1234", { url: watch.url, token: "t" }, noPause);
  expect(result.uploaded).toBe(5);
  expect(result.retries).toBe(3);
  expect(result.failed).toEqual(["~/c.js.map: 400 nope"]);
  expect(watch.maxInFlight()).toBeGreaterThan(1);
  expect(watch.attempts.filter((n) => n === "~/b.js.map")).toHaveLength(3);
});

test("a map that never gets through is reported after the bounded attempts, with no exception", async () => {
  const watch = await fakeWatch({ "~/a.js.map": ["reset", "reset", "reset", "reset", "reset", "reset"] });
  const result = await uploadSourceMaps([map("~/a.js.map")], "abc1234", { url: watch.url, token: "t" }, noPause);
  expect(result.uploaded).toBe(0);
  expect(result.failed).toHaveLength(1);
  expect(result.failed[0]).toMatch(/^~\/a\.js\.map: 0 /);
  expect(watch.attempts).toHaveLength(5);
});

test("collectSourceMaps injects debug ids and reads the maps; a build without maps is listed as empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "deploy-maps-"));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "build/assets"), { recursive: true });
  mkdirSync(join(dir, "none"));
  writeFileSync(join(dir, "build/assets/app.js"), "console.log(1);\n//# sourceMappingURL=app.js.map\n");
  writeFileSync(join(dir, "build/assets/app.js.map"), '{"version":3,"sources":["a.ts"],"mappings":"AAAA"}');
  const { files, empty } = collectSourceMaps([join(dir, "build"), join(dir, "none")]);
  expect(files.map((f) => f.name)).toEqual(["~/assets/app.js.map"]);
  expect(files[0]?.debugId).toMatch(/^[0-9a-f-]{36}$/);
  expect(readFileSync(join(dir, "build/assets/app.js"), "utf8")).toContain(`//# debugId=${files[0]?.debugId}`);
  expect(empty).toEqual([join(dir, "none")]);
});

test("a source map problem becomes a warning of the release in watch", async () => {
  const ingest = await fakeIngest();
  closers.push(ingest.close);
  const sent = await reportReleaseWarning({ WATCH_KEY: "pk_test", WATCH_HOST: ingest.host }, "abc1234", "maps failed", {
    step: "sourcemaps",
    problems: ["~/a.js.map: 0 reset"],
  });
  expect(sent).toBe(true);
  const item = ingest.items.find((i) => i.type === "error") as Record<string, unknown> | undefined;
  expect(item).toMatchObject({ level: "warning", release: "abc1234", environment: "production" });
  expect(JSON.stringify(item)).toContain("maps failed");
  // no ingest key or host (telemetry off): nothing is sent
  expect(await reportReleaseWarning({ WATCH_KEY: "", WATCH_HOST: ingest.host }, "abc1234", "x", {})).toBe(false);
});
