// Opt-in usage events of the kit CLI: nothing without the kit's offer AND the person's yes; only listed events and
// properties leave the machine; the licence link only when the agreed wording had it and the server is trusted; the
// environment switch wins; one-time events go once; the install question defaults to no and never blocks an agent.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noteFirstRun } from "../autopilot/src/kit-telemetry.ts";
import type { RunRecord } from "../autopilot/src/types.ts";
import manifestSchema from "./schemas/manifest.schema.json" with { type: "json" };
import { parseArgs } from "./src/args.ts";
import { askOnInstall, telemetry } from "./src/commands/telemetry.ts";
import type { Ctx } from "./src/ctx.ts";
import { licenceTrustDeps } from "./src/licence-trust.ts";
import { fail, KitError, type Result } from "./src/result.ts";
import {
  cleanProps,
  decide,
  readConsent,
  sendTelemetry,
  settleTelemetry,
  telemetryDeps,
  telemetryFile,
  telemetryQuestion,
} from "./src/telemetry.ts";
import { type Schema, validate } from "./src/validate.ts";

const KEY = "LK-TEST-0123456789-abcdef";
const tmp = mkdtempSync(join(tmpdir(), "kit-telemetry-"));
const home = join(tmp, "home");
type Seen = { url: string; body: Record<string, unknown> };
let seen: Seen[] = [];
let env: NodeJS.ProcessEnv = {};
const saved = { ...telemetryDeps };
const savedTrust = { ...licenceTrustDeps };
const TRUSTED = "https://licence.acme.test/api/kit/telemetry";
const OTHER = "https://other.acme.test/api/kit/telemetry";

afterAll(() => {
  Object.assign(telemetryDeps, saved);
  Object.assign(licenceTrustDeps, savedTrust);
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  seen = [];
  env = { KIT_LICENSE_KEY: KEY };
  licenceTrustDeps.home = () => home;
  licenceTrustDeps.pinned = () => [new URL(TRUSTED).origin];
  telemetryDeps.env = () => env;
  telemetryDeps.fetch = async (url, init) => {
    seen.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(null, { status: 204 });
  };
});

function repo(name: string, telemetryConfig?: Record<string, unknown>): string {
  const root = join(tmp, name);
  mkdirSync(join(root, ".kit"), { recursive: true });
  const kit = { version: "1.2.0", upstream: "https://example.com/acme-kit.git", tagPrefix: "acme-kit@", commit: "abc" };
  const manifest = {
    schema: 1,
    kind: "product",
    kit: telemetryConfig ? { ...kit, telemetry: telemetryConfig } : kit,
    product: { id: "acme-app", name: "Acme App" },
    modules: {},
    platforms: { web: { version: "1.2.0", paths: {} } },
    changes: { applied: [], skipped: {} },
  };
  writeFileSync(join(root, ".kit", "manifest.json"), JSON.stringify(manifest));
  return root;
}
const ctx = (...argv: string[]): Ctx => ({
  args: parseArgs(["telemetry", ...argv]),
  json: true,
  yes: false,
  dryRun: argv.includes("--dry-run"),
  offline: false,
  print: () => {},
});
const run = (c: Ctx): Promise<Result> =>
  telemetry(c).catch((error) => {
    if (error instanceof KitError) return fail(error.message, error.code, error.data, error.next);
    throw error;
  });
const sent = async () => {
  await settleTelemetry();
  return seen;
};

test("not offered: status says so, on refuses, nothing is written or sent", async () => {
  const root = repo("off");
  writeFileSync(join(root, "kit.json"), JSON.stringify({ name: "acme-kit", version: "1.2.0" }));
  const status = await run(ctx("status", "--dir", root));
  expect(status.data.state).toBe("not offered");
  const on = await run(ctx("on", "--dir", root));
  expect(on.status).toBe("error");
  sendTelemetry("kit_installed", { kind: "product" }, { root });
  expect(await sent()).toEqual([]);
  expect(existsSync(telemetryFile(home))).toBe(false);
});

test("offered but never decided: nothing is sent; the manifest schema accepts the config", async () => {
  const root = repo("undecided", { url: TRUSTED, licenceLink: true });
  const manifest = JSON.parse(readFileSync(join(root, ".kit", "manifest.json"), "utf8"));
  expect(validate(manifest, manifestSchema as Schema)).toEqual([]);
  expect((await run(ctx("status", "--dir", root))).data.state).toBe("off (never asked)");
  sendTelemetry("kit_installed", { kind: "product" }, { root });
  expect(await sent()).toEqual([]);
});

test("on: the opt-in event, then only listed props with short codes; 0600 file; off stops", async () => {
  const root = repo("on", { url: OTHER });
  const on = await run(ctx("on", "--dir", root));
  expect(on.status).toBe("ok");
  expect(String(on.human)).toContain("Nothing links it to you or your licence.");
  expect(statSync(telemetryFile(home)).mode & 0o777).toBe(0o600);
  sendTelemetry(
    "kit_install_failed",
    { kind: "product", step: "platforms", error_code: "exit_1", path: "/home/me/acme", extra: "x" },
    { root },
  );
  sendTelemetry("kit_install_failed", { kind: "product", step: "/home/me/acme/kit.json", error_code: "a b" }, { root });
  const [optIn, failed, freeText] = await sent();
  expect(optIn?.url).toBe(OTHER);
  expect(optIn?.body.event).toBe("kit_telemetry_opted_in");
  const id = readConsent(home)?.install_id;
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  expect(failed?.body).toMatchObject({ schema: 1, event: "kit_install_failed", install_id: id });
  expect(failed?.body.props).toEqual({
    version: "1.2.0",
    edition: "acme-kit",
    os: process.platform,
    arch: process.arch,
    kind: "product",
    step: "platforms",
    error_code: "exit_1",
  });
  expect(failed?.body.licence_ref).toBeUndefined();
  // A path or free text is never a value: dropped, the rest still goes.
  expect(freeText?.body.props).not.toHaveProperty("step");
  expect(freeText?.body.props).not.toHaveProperty("error_code");
  expect(JSON.stringify(seen)).not.toContain("acme-app");
  seen = [];
  expect((await run(ctx("off", "--dir", root))).status).toBe("ok");
  sendTelemetry("kit_installed", { kind: "product" }, { root });
  expect(await sent()).toEqual([]);
  expect(readConsent(home)?.install_id).toBe(id);
});

test("licence link: only when agreed, with a key, to a trusted licence server; keyed hash, never the key", async () => {
  const root = repo("link", { url: TRUSTED, licenceLink: true });
  expect(telemetryQuestion({ url: TRUSTED, licenceLink: true })).toContain("keyed hash of your licence key");
  await run(ctx("on", "--dir", root));
  sendTelemetry("kit_update_applied", { from_version: "1.1.0", to_version: "1.2.0", conflicts: 2 }, { root });
  const keyHash = createHash("sha256").update(KEY).digest("hex");
  const expected = createHmac("sha256", keyHash).update("kit-telemetry/v1").digest("hex");
  const all = await sent();
  expect(all.at(-1)?.body.licence_ref).toBe(expected);
  expect(JSON.stringify(all)).not.toContain(KEY);
  expect(JSON.stringify(all)).not.toContain(keyHash);
  // --anonymous: the same kit, no link
  seen = [];
  await run(ctx("on", "--dir", root, "--anonymous"));
  sendTelemetry("kit_update_applied", { from_version: "1.1.0" }, { root });
  expect((await sent()).at(-1)?.body.licence_ref).toBeUndefined();
  // agreed, but the server is not a trusted licence server: no link
  seen = [];
  decide({ url: OTHER, licenceLink: true }, true, home);
  sendTelemetry("kit_update_applied", { from_version: "1.1.0" }, { root });
  expect((await sent()).at(-1)?.body.licence_ref).toBeUndefined();
});

test("the environment wins: KIT_TELEMETRY=0 or DO_NOT_TRACK=1 sends nothing", async () => {
  const root = repo("env", { url: TRUSTED });
  decide({ url: TRUSTED }, true, home);
  for (const off of [{ KIT_TELEMETRY: "0" }, { DO_NOT_TRACK: "1" }]) {
    env = off;
    sendTelemetry("kit_installed", { kind: "product" }, { root });
    expect((await run(ctx("status", "--dir", root))).data.state).toContain("off (KIT_TELEMETRY=0");
  }
  expect(await sent()).toEqual([]);
});

test("first autopilot run: completed once, failed once, skipped runs never", async () => {
  const root = repo("first", { url: TRUSTED });
  decide({ url: TRUSTED }, true, home);
  const r = (status: string, outcome: string) =>
    ({ status, outcome, kind: "bugfix", started_at: 1000, ended_at: 61000 }) as unknown as RunRecord;
  noteFirstRun({ repoDir: root }, r("skipped", "nothing_to_do"));
  noteFirstRun({ repoDir: root }, r("failed", "agent_error: the agent said /home/me/x"));
  noteFirstRun({ repoDir: root }, r("failed", "agent_error"));
  noteFirstRun({ repoDir: root }, r("ok", "merged"));
  noteFirstRun({ repoDir: root }, r("ok", "merged"));
  const events = (await sent()).map((s) => [s.body.event, s.body.props]);
  expect(events).toEqual([
    [
      "autopilot_first_run_failed",
      expect.objectContaining({ job: "bugfix", step: "failed", error_code: "agent_error" }),
    ],
    ["autopilot_first_run_completed", expect.objectContaining({ job: "bugfix", result: "ok", duration_s: 60 })],
  ]);
});

test("install question: no terminal = not asked (question for the agent), Enter = no, y = yes", async () => {
  const root = repo("ask", { url: TRUSTED });
  const config = { url: TRUSTED };
  // json / no terminal: nothing decided, the wording is returned
  const agent = askOnInstall(ctx(), config, root, { ask: () => "y", tty: () => false });
  expect(agent?.state).toContain("not asked");
  expect(agent?.question).toBe(telemetryQuestion(config));
  expect(existsSync(telemetryFile(home))).toBe(false);
  expect(askOnInstall(ctx(), null, root)).toBeNull();
  const person = { ...ctx(), json: false };
  let shown = "";
  const ask = (q: string) => {
    shown = q;
    return "";
  };
  expect(askOnInstall(person, config, root, { ask, tty: () => true })?.state).toBe("off");
  expect(shown).toEndWith("[y/N] ");
  expect(readConsent(home)?.enabled).toBe(false);
  // decided once: never asked again
  expect(askOnInstall(person, config, root, { ask: () => "y", tty: () => true })?.state).toBe("off");
  rmSync(telemetryFile(home));
  expect(askOnInstall(person, config, root, { ask: () => "Yes", tty: () => true })?.state).toBe("on");
  expect(readConsent(home)?.enabled).toBe(true);
  expect(cleanProps("kit_installed", { platforms: "web,ios", duration_s: 12.345 })).toEqual({
    platforms: "web,ios",
    duration_s: 12.35,
  });
  expect((await sent()).map((s) => s.body.event)).toEqual(["kit_telemetry_opted_in"]);
});
