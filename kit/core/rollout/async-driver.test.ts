import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trySplitAsync, workersDriver } from "./src/index.ts";

const dirs: string[] = [];
const savedPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = savedPath;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A fake `bunx` on PATH: every wrangler call takes `seconds`; `versions upload` reports a version id through
 * WRANGLER_OUTPUT_FILE_PATH like wrangler 4; the first `notVisible` calls of `versions deploy` answer code 100146.
 */
function fakeWrangler(seconds: number, notVisible = 0) {
  const dir = mkdtempSync(join(tmpdir(), "kit-async-driver-"));
  dirs.push(dir);
  const count = join(dir, "count");
  writeFileSync(count, "0");
  writeFileSync(
    join(dir, "bunx"),
    `#!/bin/sh
echo "$*" >> "${join(dir, "calls")}"
sleep ${seconds}
case "$*" in
  *"versions upload"*) echo '{"type":"version-upload","version_id":"v-'"$$"'"}' > "$WRANGLER_OUTPUT_FILE_PATH" ;;
  *"versions deploy"*) n=$(($(cat "${count}") + 1)); echo "$n" > "${count}"
    if [ "$n" -le ${notVisible} ]; then echo "✘ [ERROR] not found [code: 100146]" >&2; exit 1; fi ;;
esac
exit 0
`,
  );
  chmodSync(join(dir, "bunx"), 0o755);
  process.env.PATH = `${dir}:${savedPath}`;
  return { calls: () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n") };
}

test("workersDriver: wrangler calls do not block the event loop, so two Workers upload at the same time", async () => {
  const host = fakeWrangler(1);
  const cf = { dryRun: false };
  const api = workersDriver(cf, { cwd: ".", config: "api.json", name: "demo-api" }, "abc");
  const web = workersDriver(cf, { cwd: ".", config: "web.json", name: "demo-web" }, "abc");
  let ticks = 0;
  const timer = setInterval(() => ticks++, 100);
  const started = Date.now();
  // upload = versions upload + triggers deploy: 2 s per Worker, 4 s if the calls blocked one another
  const ids = await Promise.all([api.upload(), web.upload()]);
  const elapsed = Date.now() - started;
  clearInterval(timer);
  expect(ids.every((id) => id.startsWith("v-"))).toBe(true);
  expect(elapsed).toBeLessThan(3_500);
  // the event loop kept running during the uploads (other work of the release: source maps, health polls)
  expect(ticks).toBeGreaterThanOrEqual(10);
  expect(host.calls().filter((c) => c.includes("versions upload"))).toHaveLength(2);
});

test("trySplitAsync: a version not visible yet (code 100146) is asked again after async pauses", async () => {
  fakeWrangler(0, 2);
  const pauses: number[] = [];
  const result = await trySplitAsync(
    { dryRun: false },
    { cwd: ".", config: "w.json", name: "demo-api" },
    [
      { id: "v2", percentage: 10 },
      { id: "v1", percentage: 90 },
    ],
    "stage 10% abc",
    { delaysMs: [5, 5, 5], sleep: async (ms) => void pauses.push(ms), log: () => {} },
  );
  expect(result).toEqual({ ok: true, detail: "", attempts: 3 });
  expect(pauses).toEqual([5, 5]);
});

test("workersDriver: a failing wrangler call rejects with the command and its output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-async-driver-"));
  dirs.push(dir);
  writeFileSync(join(dir, "bunx"), `#!/bin/sh\necho "✘ [ERROR] Authentication error [code: 10000]" >&2\nexit 1\n`);
  chmodSync(join(dir, "bunx"), 0o755);
  process.env.PATH = `${dir}:${savedPath}`;
  const driver = workersDriver({ dryRun: false }, { cwd: ".", config: "w.json", name: "demo-api" }, "abc");
  await expect(Promise.resolve(driver.upload())).rejects.toThrow("Authentication error [code: 10000]");
  expect(await driver.current()).toBeUndefined();
});
