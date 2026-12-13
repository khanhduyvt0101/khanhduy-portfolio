// `kit update --check` and the doctor line: off without a latest-release URL, silent when up to date, never a failure.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "./src/args.ts";
import { doctor } from "./src/commands/doctor.ts";
import { update } from "./src/commands/update.ts";
import type { Ctx } from "./src/ctx.ts";
import { latestReleaseDeps } from "./src/latest-release.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-update-check-"));
const realFetch = latestReleaseDeps.fetch;
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  latestReleaseDeps.fetch = realFetch;
});

const URL = "https://example.com/releases/latest.json";
let calls: { url: string; request: RequestInit }[] = [];
let answer: () => Response;
beforeEach(() => {
  calls = [];
  latestReleaseDeps.fetch = async (url, request) => {
    calls.push({ url, request });
    return answer();
  };
});

function repo(name: string, latestReleaseUrl?: string): string {
  const root = join(tmp, name);
  mkdirSync(join(root, ".kit"), { recursive: true });
  const kit = { version: "1.2.0", upstream: "https://example.com/acme-kit.git", tagPrefix: "acme-kit@", commit: "" };
  const manifest = {
    schema: 1,
    kind: "product",
    kit: latestReleaseUrl ? { ...kit, latestReleaseUrl } : kit,
    product: { id: "acme-app", name: "Acme App" },
    modules: {},
    platforms: {},
    changes: { applied: [], skipped: {} },
  };
  writeFileSync(join(root, ".kit", "manifest.json"), JSON.stringify(manifest));
  return root;
}
const printed: string[] = [];
const ctx = (...argv: string[]): Ctx => ({
  args: parseArgs(argv),
  json: false,
  yes: false,
  dryRun: false,
  offline: argv.includes("--offline"),
  print: (line) => printed.push(line),
});
const check = (root: string, ...flags: string[]) => update(ctx("update", "--check", "--dir", root, ...flags));

test("no latest-release URL: nothing is asked or printed by update --check and doctor", async () => {
  const root = repo("off");
  const result = await check(root);
  expect([result.code, result.human, result.data]).toEqual([0, "", { checked: false, why: "off" }]);
  const report = await doctor(ctx("doctor", "--dir", root));
  expect((report.data.findings as { id: string }[]).some((f) => f.id === "kit-update-available")).toBe(false);
  expect(calls).toEqual([]);
});

test("a URL: one GET without a body; a newer version is reported, the same version is silent, no network is no failure", async () => {
  const root = repo("on", URL);
  answer = () =>
    Response.json({ version: "1.3.0", date: "2026-01-05", breaking: true, notes: "https://example.com/notes/1.3.0" });
  const newer = await check(root);
  expect(newer.code).toBe(0);
  expect(newer.human).toBe(
    "new kit version available: 1.3.0 (2026-01-05), installed 1.2.0; has breaking changes; notes: https://example.com/notes/1.3.0",
  );
  expect(newer.data).toMatchObject({ checked: true, updateAvailable: true, latest: { version: "1.3.0" } });
  expect(calls.map((c) => [c.url, c.request.method, c.request.body])).toEqual([[URL, "GET", undefined]]);
  expect(Object.keys(c0Headers()).sort()).toEqual(["accept", "user-agent"]);

  printed.length = 0;
  const report = await doctor(ctx("doctor", "--dir", root));
  const finding = (report.data.findings as { id: string; severity: string }[]).find(
    (f) => f.id === "kit-update-available",
  );
  expect(finding?.severity).toBe("info");
  expect(printed.filter((line) => line.includes("new kit version available: 1.3.0")).length).toBe(1);

  answer = () => Response.json({ version: "1.2.0" });
  const same = await check(root);
  expect([same.code, same.human, same.data.updateAvailable]).toEqual([0, "", false]);

  for (const broken of [
    () => {
      throw new TypeError("fetch failed");
    },
    () => new Response("oops", { status: 500 }),
    () => new Response("<html>", { status: 200 }),
    () => Response.json({ version: "not-a-version" }),
  ]) {
    answer = broken;
    const result = await check(root);
    expect([result.code, result.human, result.data]).toEqual([0, "", { checked: false, why: "unreachable" }]);
  }
  const before = calls.length;
  expect((await check(root, "--offline")).data).toEqual({ checked: false, why: "offline" });
  expect(calls.length).toBe(before);
});

const c0Headers = () => calls[0]?.request.headers as Record<string, string>;
