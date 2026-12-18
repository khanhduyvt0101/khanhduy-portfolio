// service-harden.ts + service-hardening.ts: the profile, its validation, and drop-ins against a scratch prefix with a
// recording stand-in for systemctl. Nothing here reaches systemd.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DROPIN,
  HARDEN_EXIT,
  type HardenSys,
  hardenInstall,
  hardenMain,
  loadHardenConfig,
} from "./src/service-harden.ts";
import { hardeningLines, validateHardening } from "./src/service-hardening.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-service-harden-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;

function world(
  units: Record<string, unknown>,
  state: { active?: boolean; healthy?: boolean[]; started?: number } = {},
) {
  const dir = join(tmp, `w${n++}`);
  mkdirSync(dir, { recursive: true });
  const config = join(dir, "hardening.json");
  writeFileSync(config, JSON.stringify({ units }));
  const logs: string[] = [];
  const calls: string[] = [];
  const health = [...(state.healthy ?? [true])];
  const sys: HardenSys = {
    run(argv) {
      calls.push(argv.join(" "));
      if (argv[1] === "is-active") return { code: state.active === false ? 3 : 0, out: "" };
      if (argv[1] === "list-units") return { code: 0, out: "app@blue.service loaded active running x\n" };
      if (argv[1] === "show") return { code: 0, out: `@${Math.floor((state.started ?? 0) / 1000)}\n` };
      if (argv[0] === "systemd-analyze")
        return { code: 0, out: `→ Overall exposure level for ${argv[3]}: 2.1 OK :-)\n` };
      return { code: 0, out: "" };
    },
    fetchOk: async () => (health.length > 1 ? (health.shift() as boolean) : (health[0] as boolean)),
    sleep: async () => {},
    now: () => Date.parse("2026-12-18T12:00:00Z"),
    log: (l) => logs.push(l),
  };
  const go = (...argv: string[]) => hardenMain(["--config", config, ...argv], sys, { KIT_HARDEN_ROOT: dir });
  const file = (u: string) => join(dir, "etc/systemd/system", `${u}.d`, DROPIN);
  return { dir, config, logs, calls, go, file, sys };
}

describe("hardening profile", () => {
  test("strict defaults: no capabilities, read-only system, only the listed paths writable", () => {
    const lines = hardeningLines({ user: "svc", readWritePaths: ["{data}", "/run/svc"] }, { data: "/var/lib/svc" });
    for (const l of [
      "User=svc",
      "NoNewPrivileges=yes",
      "ProtectSystem=strict",
      "ProtectHome=yes",
      "PrivateDevices=yes",
    ])
      expect(lines).toContain(l);
    expect(lines).toContain("CapabilityBoundingSet=");
    expect(lines).toContain("RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6");
    expect(lines.slice(-2)).toEqual(["ReadWritePaths=", "ReadWritePaths=/var/lib/svc /run/svc"]);
    expect(lines).not.toContain("MemoryDenyWriteExecute=yes"); // Bun's JIT needs W+X pages
  });
  test("relaxations need an exception with a reason and a date; unknown keys are refused", () => {
    expect(() => validateHardening({ capabilities: ["CAP_NET_BIND_SERVICE"] }, "x")).toThrow("needs an exception");
    expect(() => validateHardening({ user: "root" }, "x")).toThrow("needs an exception");
    expect(() => validateHardening({ protectSytem: "no" }, "x")).toThrow("unknown hardening key");
    expect(() => validateHardening({ user: "root", exception: { reason: "", until: "2027-01-01" } }, "x")).toThrow();
    const ok = { capabilities: ["CAP_NET_BIND_SERVICE"], exception: { reason: "port 443", until: "2027-01-01" } };
    expect(validateHardening(ok, "x")).toBe(ok);
  });
});

describe("service-harden drop-ins", () => {
  test("install writes one drop-in per unit, idempotent; --check clean; uninstall removes them", async () => {
    const w = world({ "svc.service": { hardening: { readWritePaths: ["/var/lib/svc"] } } });
    expect(await w.go("install")).toBe(HARDEN_EXIT.ok);
    expect(readFileSync(w.file("svc.service"), "utf8")).toContain("[Service]\nNoNewPrivileges=yes\n");
    w.logs.length = 0;
    expect(await w.go("install")).toBe(HARDEN_EXIT.ok);
    expect(w.logs).toEqual(["service-harden: no change"]);
    expect(await w.go("--check")).toBe(HARDEN_EXIT.ok);
    expect(await w.go("uninstall")).toBe(HARDEN_EXIT.ok);
    expect(existsSync(w.file("svc.service"))).toBe(false);
    expect(await w.go("--check")).toBe(HARDEN_EXIT.none);
  });
  test("--check names an edited drop-in, a stale one and an expired exception", async () => {
    const w = world({
      "a.service": { hardening: {} },
      "b.service": { hardening: { user: "root", exception: { reason: "migration", until: "2026-12-01" } } },
    });
    await w.go("install");
    writeFileSync(w.file("a.service"), "[Service]\n");
    mkdirSync(join(w.dir, "etc/systemd/system/old.service.d"), { recursive: true });
    writeFileSync(join(w.dir, "etc/systemd/system/old.service.d", DROPIN), "x");
    w.logs.length = 0;
    expect(await w.go("--check")).toBe(HARDEN_EXIT.drift);
    expect(w.logs.join("\n")).toContain("differs: a.service");
    expect(w.logs.join("\n")).toContain("stale: old.service");
    expect(w.logs.join("\n")).toContain("exception expired 2026-12-01: b.service (migration)");
  });
  test("listed exceptions: reported while valid, drift once expired", async () => {
    const w = world({ "a.service": { hardening: {} } });
    const cfg = JSON.parse(readFileSync(w.config, "utf8"));
    cfg.exceptions = { "agent.service": { reason: "runs agents as root", until: "2026-12-01" } };
    writeFileSync(w.config, JSON.stringify(cfg));
    await w.go("install");
    w.logs.length = 0;
    expect(await w.go("--check")).toBe(HARDEN_EXIT.drift);
    expect(w.logs.join("\n")).toContain("exception expired 2026-12-01: agent.service (runs agents as root)");
  });
  test("a bad config is a usage error, never a write", async () => {
    const w = world({ "x.service": { hardening: { capabilities: ["CAP_SYS_ADMIN"] } } });
    expect(await w.go("install")).toBe(HARDEN_EXIT.usage);
    expect(existsSync(w.file("x.service"))).toBe(false);
    const v = world({ "y.service": { hardening: {}, health: "http://example.com/" } });
    expect(await v.go("install")).toBe(HARDEN_EXIT.usage);
  });
  test("--restart: restarts each active instance, waits for health, puts the old drop-in back when unhealthy", async () => {
    const units = { "app@.service": { hardening: {}, health: "http://127.0.0.1:1/health" } };
    const good = world(units);
    const opts = (w: ReturnType<typeof world>) => ({
      config: loadHardenConfig(JSON.stringify({ units }), "t"),
      source: "t",
      root: `${w.dir}/`,
      sys: w.sys,
      live: true,
      restart: "all",
      waitS: 1,
    });
    expect(await hardenInstall(opts(good))).toBe(HARDEN_EXIT.ok);
    expect(good.calls).toContain("systemctl restart app@blue.service");
    expect(good.logs.join("\n")).toMatch(/app@blue.service: restarted, healthy in/);
    const bad = world(units, { healthy: [false, false, false, false, true] });
    expect(await hardenInstall(opts(bad))).toBe(HARDEN_EXIT.drift);
    expect(existsSync(bad.file("app@.service"))).toBe(false); // there was none before: rolled back to none
    expect(bad.calls.filter((c) => c === "systemctl restart app@blue.service").length).toBe(2);
    expect(bad.logs.join("\n")).toContain("rolled back (healthy again)");
  });
  test("--restart <unit> writes only that unit's drop-in", async () => {
    const w = world({ "a.service": { hardening: {} }, "b.service": { hardening: {} } });
    const cfg = loadHardenConfig(readFileSync(w.config, "utf8"), "t");
    await hardenInstall({ config: cfg, source: "t", root: `${w.dir}/`, sys: w.sys, live: true, restart: "a.service" });
    expect(existsSync(w.file("a.service"))).toBe(true);
    expect(existsSync(w.file("b.service"))).toBe(false);
  });
  test("score reads systemd-analyze per instance of a template unit", async () => {
    const w = world({ "app@.service": { hardening: {} } });
    expect(await w.go("score")).toBe(HARDEN_EXIT.ok);
    expect(w.logs).toEqual(["app@blue.service 2.1"]);
  });
});
