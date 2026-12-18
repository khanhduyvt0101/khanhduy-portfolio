import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "./src/args.ts";
import { run } from "./src/run.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.KIT_WATCH_CLI;
});

const sh = (cwd: string, ...cmd: string[]) => {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString();
};
const catalogue = (events: Record<string, unknown>) => ({
  schema: 1,
  product: "acme",
  funnel: ["visit", "signup", "activation"],
  activation: { event: "scan_finished", within_days: 7 },
  events,
  legacy: { "Scan Done": "scan_finished" },
});
const SCAN = { q: "Do people finish a scan?", layer: "client", props: { pages_count: "number", source: ["camera"] } };

function repo(files: Record<string, string | object>): string {
  const dir = mkdtempSync(join(tmpdir(), "kit-events-"));
  dirs.push(dir);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), typeof body === "string" ? body : `${JSON.stringify(body, null, 2)}\n`);
  }
  sh(dir, "git", "init", "-q", "-b", "main");
  sh(dir, "git", "-c", "user.email=a@example.com", "-c", "user.name=a", "add", "-A");
  sh(dir, "git", "-c", "user.email=a@example.com", "-c", "user.name=a", "commit", "-qm", "init");
  return dir;
}
const kit = (dir: string, ...argv: string[]) => run(["events", ...argv, "--dir", dir], true);

test("check: no catalogue is ok; an invalid one fails with exit 5", async () => {
  const empty = repo({ "README.md": "x" });
  expect((await kit(empty, "check")).code).toBe(0);
  const bad = repo({ "telemetry/events.json": { schema: 1, product: "acme", events: { "Signed Up": { q: "" } } } });
  const r = await kit(bad, "check");
  expect(r.code).toBe(5);
  expect(r.reason).toContain("snake_case");
  expect(r.reason).toContain("activation");
});

test("check: release diff refuses a removed prop and an undeprecated removal; deprecate-then-remove passes", async () => {
  const dir = repo({ "telemetry/events.json": catalogue({ scan_finished: SCAN, export_done: { q: "Exports?" } }) });
  sh(dir, "git", "tag", "acme-web@1.0.0");
  writeFileSync(
    join(dir, "telemetry/events.json"),
    JSON.stringify(catalogue({ scan_finished: { ...SCAN, props: { source: ["camera", "file"] } } })),
  );
  const r = await kit(dir, "check");
  expect(r.code).toBe(5);
  expect(r.reason).toContain('property "pages_count" was removed');
  expect(r.reason).toContain('"export_done" was removed without being deprecated');
  // a list of codes may grow; a deprecated event may go
  const ok = repo({
    "telemetry/events.json": catalogue({ scan_finished: SCAN, export_done: { q: "Exports?", deprecated: "1.1.0" } }),
  });
  sh(ok, "git", "tag", "acme-web@1.1.0");
  writeFileSync(
    join(ok, "telemetry/events.json"),
    JSON.stringify(catalogue({ scan_finished: { ...SCAN, props: { ...SCAN.props, source: ["camera", "file"] } } })),
  );
  expect((await kit(ok, "check")).code).toBe(0);
});

test("check: text scans ratchet against telemetry/lint-baseline.json", async () => {
  const dir = repo({
    "telemetry/events.json": catalogue({ scan_finished: SCAN }),
    "web/src/a.ts": `track("scan_finished", {});\ntrack("signed_up", { method: "x" });\ntrack("Scan Clicked");\n`,
    "web/src/b.ts": `import posthog from "posthog-js";\n`,
    "web/src/a.test.ts": `track("fixture_only");\n`,
    "kit/core/x.ts": `track("vendored_name");\n`,
    "ios/App/Events.swift": `enum Ev: String { case scan = "scan_finished"; case odd = "share_opened" }\n`,
  });
  const r = await kit(dir, "check");
  expect(r.code).toBe(5);
  expect(r.data.counts).toEqual({ unknown_track: 1, raw_sdk_import: 1, native_unknown: 1 });
  expect((await kit(dir, "check", "--update-baseline")).code).toBe(4); // raising needs --yes
  expect((await kit(dir, "check", "--update-baseline", "--yes")).code).toBe(0);
  expect((await kit(dir, "check")).code).toBe(0);
  writeFileSync(join(dir, "web/src/b.ts"), "export {};\n");
  const down = await kit(dir, "check");
  expect(down.code).toBe(0);
  expect(down.next).toEqual(["kit events check --update-baseline"]);
});

test("gen writes a Biome-clean events.gen.ts; --check fails when stale", async () => {
  const dir = repo({ "telemetry/events.json": catalogue({ scan_finished: SCAN }) });
  expect((await kit(dir, "gen", "--check")).code).toBe(5);
  expect((await kit(dir, "gen")).code).toBe(0);
  const text = readFileSync(join(dir, "telemetry/events.gen.ts"), "utf8");
  expect(text).toContain('scan_finished: {\n    pages_count?: number;\n    source?: "camera";\n  };');
  expect(text).toContain("signed_up: {\n    method: string;");
  expect(text).toContain('export const ACTIVATION_EVENT: EventName | null = "scan_finished";');
  expect((await kit(dir, "gen", "--check")).code).toBe(0);
  // the kit formatter leaves the generated text alone
  const biome = join(import.meta.dir, "..", "..", "node_modules", ".bin", "biome");
  const conf = join(import.meta.dir, "..", "..", "core", "config", "biome.base.json");
  writeFileSync(join(dir, "biome.json"), JSON.stringify({ extends: [conf] }));
  const fmt = Bun.spawnSync([biome, "format", "telemetry/events.gen.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  expect(fmt.stderr.toString() + fmt.stdout.toString()).not.toContain("Formatter would have printed");
  expect(fmt.exitCode).toBe(0);
});

test("audit: unknown and missing findings; --report sends warnings and resolves the ones gone", async () => {
  const dir = repo({ "telemetry/events.json": catalogue({ scan_finished: SCAN, share_opened: { q: "Shares?" } }) });
  // back-date the commit so both events were catalogued a full window ago
  sh(
    dir,
    "git",
    "-c",
    "user.email=a@example.com",
    "-c",
    "user.name=a",
    "commit",
    "-q",
    "--amend",
    "--no-edit",
    "--date=2020-01-01T00:00:00",
  );
  Bun.spawnSync(["git", "commit", "-q", "--amend", "--no-edit"], {
    cwd: dir,
    env: {
      ...process.env,
      GIT_COMMITTER_DATE: "2020-01-01T00:00:00",
      GIT_AUTHOR_NAME: "a",
      GIT_AUTHOR_EMAIL: "a@example.com",
      GIT_COMMITTER_NAME: "a",
      GIT_COMMITTER_EMAIL: "a@example.com",
    },
  });
  const log = join(dir, "watch.log");
  const fake = join(dir, "fake-watch");
  writeFileSync(
    fake,
    `#!/bin/sh\necho "$@" >> ${log}\ncase "$1" in\n events) echo '[{"event":"scan_finished","count":4},{"event":"Old Thing","count":2},{"event":"$pageview","count":9},{"event":"Scan Done","count":1}]';;\n send) cat >> ${log};;\n issues) echo '[{"short_id":"ACME-1","title":"telemetry/unknown/gone_name: x"},{"short_id":"ACME-2","title":"telemetry/missing/share_opened: y"}]';;\nesac\n`,
  );
  chmodSync(fake, 0o755);
  process.env.KIT_WATCH_CLI = fake;
  const dry = await kit(dir, "audit");
  expect(dry.code).toBe(0);
  expect((dry.data.findings as { key: string }[]).map((f) => f.key)).toEqual([
    "telemetry/missing/share_opened",
    "telemetry/unknown/Old Thing",
  ]);
  expect(readFileSync(log, "utf8")).not.toContain("send");
  const rep = await kit(dir, "audit", "--report");
  expect(rep.data.resolved).toEqual(["ACME-1"]);
  const sent = readFileSync(log, "utf8");
  expect(sent).toContain('"fingerprint":["telemetry/unknown/Old Thing"]');
  expect(sent).toContain('"level":"warning"');
  expect(sent).toContain("resolve ACME-1");
  expect(sent).not.toContain("resolve ACME-2");
});

test("events is listed in the CLI spec", () => {
  expect(parseArgs(["events", "check"]).positionals).toEqual(["check"]);
});
