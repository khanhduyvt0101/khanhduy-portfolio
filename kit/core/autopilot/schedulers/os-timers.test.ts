import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchdSafeTmp } from "../test/launchd-tmp.ts";
import {
  check,
  defaultKind,
  type Entry,
  install,
  localSlots,
  type Opts,
  onCalendar,
  render,
  WINDOWS_HINT,
} from "./os-timers.ts";

/**
 * OS timers from `autopilot schedule`: cron -> systemd calendar (UTC) and local-time slots (launchd, cron), and an
 * idempotent install / check against stand-in `systemctl`, `launchctl` and `crontab` on PATH.
 */
const entries: Entry[] = [
  {
    id: "demo-bugfix",
    cron: "13 */6 * * *",
    cwd: "/srv/demo",
    command: "bun kit/core/autopilot/src/main.ts run bugfix",
    timeoutS: 5700,
  },
  {
    id: "demo-digest",
    cron: "45 1 * * *",
    cwd: "/srv/demo",
    command: "bun kit/core/autopilot/src/main.ts report digest",
    timeoutS: 300,
  },
];
const services: Entry[] = [
  { id: "demo-urgent-listen", cron: "", cwd: "/srv/demo", command: "bun kit/core/autopilot/src/main.ts listen" },
];

test("cron expressions become systemd calendars in UTC", () => {
  expect(onCalendar("13 */6 * * *")).toBe("*-*-* 0,6,12,18:13:00 UTC");
  expect(onCalendar("30 20 * * 1")).toBe("Mon *-*-* 20:30:00 UTC");
  expect(onCalendar("*/15 * * * *")).toBe("*-*-* *:0,15,30,45:00 UTC");
  expect(onCalendar("0 9 1 1-3 *")).toBe("*-1,2,3-1 9:0:00 UTC");
  expect(() => onCalendar("0 9 1 * 1")).toThrow(/both day-of-month and day-of-week/);
  // The OS's own parser agrees, where it is installed.
  if (Bun.which("systemd-analyze"))
    for (const c of ["13 */6 * * *", "30 20 * * 1", "*/15 * * * *", "0 9 1 1-3 *"])
      expect(
        Bun.spawnSync(["systemd-analyze", "calendar", onCalendar(c)], { stdout: "ignore", stderr: "ignore" }).exitCode,
      ).toBe(0);
});

test("launchd and cron get local times: UTC shifted by the machine's offset, weekdays carried", () => {
  expect(localSlots("13 */6 * * *", 0)).toEqual([
    { minute: [13], hour: [0, 6, 12, 18], dom: null, month: null, dow: null },
  ]);
  expect(localSlots("13 */6 * * *", 60)).toEqual([
    { minute: [13], hour: [1, 7, 13, 19], dom: null, month: null, dow: null },
  ]);
  // 20:30 UTC Monday = 03:30 Tuesday at UTC+7.
  expect(localSlots("30 20 * * 1", 420)).toEqual([{ minute: [30], hour: [3], dom: null, month: null, dow: [2] }]);
  // Half-hour zones move the minute.
  expect(localSlots("0 2 * * *", -330)).toEqual([{ minute: [30], hour: [20], dom: null, month: null, dow: null }]);
  expect(localSlots("*/15 * * * *", 330)[0]?.minute).toEqual([0, 15, 30, 45]);
  expect(() => localSlots("0 0 1 * *", -60)).toThrow(/crosses midnight/);
});

// stand-ins live where a launchd job could read them (a Mac build job's TMPDIR is on /Volumes/..., refused on purpose)
const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function stubs() {
  const dir = mkdtempSync(join(launchdSafeTmp(), "kit-os-timers-"));
  made.push(dir);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "calls");
  const tab = join(dir, "crontab.txt");
  const sh = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  sh("systemctl", `case "$*" in *is-enabled*) echo enabled;; esac`);
  sh("launchctl", "exit 0");
  sh("crontab", `if [ "$1" = "-l" ]; then [ -f "${tab}" ] && cat "${tab}" || exit 1; else cat > "${tab}"; fi`);
  // Explicit paths, never PATH: a test must not reach the machine's real scheduler.
  const tools = { systemctl: join(bin, "systemctl"), launchctl: join(bin, "launchctl"), crontab: join(bin, "crontab") };
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  return { dir, tab, calls, tools };
}

const opts = (kind: Opts["kind"], t: ReturnType<typeof stubs>): Opts => ({
  kind,
  tools: t.tools,
  scope: "user",
  dir: join(t.dir, "units"),
  envFiles: ["/etc/demo/env"],
  path: "/usr/bin:/bin",
  logDir: join(t.dir, "logs"),
  offsetMin: 60,
});

describe("install and check are idempotent", () => {
  test("systemd: one service + timer per entry, the listener kept running, stale units removed", () => {
    const t = stubs();
    const o = opts("systemd", t);
    const plan = render("demo", entries, services, o);
    expect(plan.files.map((f) => f.path.split("/").pop())).toEqual([
      "kit-autopilot-demo-bugfix.service",
      "kit-autopilot-demo-bugfix.timer",
      "kit-autopilot-demo-digest.service",
      "kit-autopilot-demo-digest.timer",
      "kit-autopilot-demo-urgent-listen.service",
    ]);
    const svc = plan.files[0]?.content ?? "";
    expect(svc).toContain("TimeoutStartSec=5700");
    expect(svc).toContain("EnvironmentFile=-/etc/demo/env");
    expect(svc).toContain("exec bun kit/core/autopilot/src/main.ts run bugfix >>");
    expect(plan.files[1]?.content).toContain("OnCalendar=*-*-* 0,6,12,18:13:00 UTC");
    expect(plan.files[4]?.content).toContain("Restart=always");
    expect(check(plan, o)).toContain(`missing ${plan.files[0]?.path}`);
    expect(install(plan, o)).toHaveLength(5);
    expect(t.calls()).toContain("systemctl --user enable --now kit-autopilot-demo-bugfix.timer");
    expect(t.calls()).toContain("systemctl --user enable --now kit-autopilot-demo-urgent-listen.service");
    expect(t.calls()).not.toContain("enable --now kit-autopilot-demo-bugfix.service");
    expect(check(plan, o)).toEqual([]);
    expect(install(plan, o)).toEqual([]);
    // A job removed from kit.config: its units are stale until the next install removes them.
    const smaller = render("demo", entries.slice(1), services, o);
    expect(check(smaller, o).filter((d) => d.startsWith("stale"))).toHaveLength(2);
    expect(install(smaller, o)).toContain(`removed ${plan.files[1]?.path}`);
    expect(t.calls()).toContain("systemctl --user disable --now kit-autopilot-demo-bugfix.timer");
    expect(check(smaller, o)).toEqual([]);
    // Another product's units in the same folder are never touched.
    expect(render("demo-two", [], [], o).files).toEqual([]);
    expect(check(render("demo-two", [], [], o), o)).toEqual([]);
  });

  test("launchd: one agent per entry with local calendar intervals", () => {
    const t = stubs();
    const o = opts("launchd", t);
    const plan = render("demo", entries, services, o);
    const bugfix = plan.files[0]?.content ?? "";
    expect(bugfix).toContain("<key>Label</key><string>dev.kit.autopilot.demo-bugfix</string>");
    expect(bugfix.match(/<dict><key>Minute<\/key><integer>13<\/integer><key>Hour<\/key>/g)).toHaveLength(4);
    expect(bugfix).toContain("<integer>19</integer>");
    expect(plan.files[2]?.content).toContain("<key>KeepAlive</key><true/>");
    install(plan, o);
    expect(t.calls()).toMatch(/launchctl bootstrap gui\/\d+ .*dev\.kit\.autopilot\.demo-bugfix\.plist/);
    expect(check(plan, o)).toEqual([]);
    expect(install(plan, o)).toEqual([]);
  });

  test("launchd plist: valid, PATH and cwd set, the log also takes what fails before the command; protected paths refused", () => {
    const t = stubs();
    const o = { ...opts("launchd", t), home: "/Users/ana" };
    const [bugfix = "", , listen = ""] = render("demo", entries, services, o).files.map((f) => f.content);
    const log = join(t.dir, "logs", "demo-bugfix.log");
    // A job on another volume once failed every run with "Operation not permitted" before its own redirect, and
    // launchd had nowhere to write it: the log stayed empty. launchd now writes the job's stdout and stderr there too.
    expect(bugfix).toContain(`<key>StandardOutPath</key><string>${log}</string>`);
    expect(bugfix).toContain(`<key>StandardErrorPath</key><string>${log}</string>`);
    expect(listen).toContain(
      `<key>StandardErrorPath</key><string>${join(t.dir, "logs", "demo-urgent-listen.log")}</string>`,
    );
    expect(bugfix).toContain(
      "<string>cd '/srv/demo' &amp;&amp; export PATH='/usr/bin:/bin' &amp;&amp; set -a &amp;&amp; . '/etc/demo/env' &amp;&amp; " +
        `set +a &amp;&amp; exec bun kit/core/autopilot/src/main.ts run bugfix &gt;&gt; '${log}' 2&gt;&amp;1</string>`,
    );
    // 13 */6 UTC at UTC+1: four local slots, each its own dict
    expect(bugfix).toContain(
      "<key>StartCalendarInterval</key><array>\n  <dict><key>Minute</key><integer>13</integer><key>Hour</key><integer>1</integer></dict>",
    );
    if (Bun.which("plutil")) {
      const f = join(t.dir, "bugfix.plist");
      writeFileSync(f, bugfix);
      expect(Bun.spawnSync(["plutil", "-lint", f]).exitCode).toBe(0);
    }
    // macOS privacy protection: a launchd job cannot open other volumes or Desktop/Documents/Downloads
    for (const cwd of ["/Volumes/Builds/demo", "/Users/ana/Documents/demo", "/Users/ana/Library/CloudStorage/x"])
      expect(() => render("demo", [{ ...entries[0], cwd } as Entry], [], o)).toThrow(/privacy protection/);
    expect(() => render("demo", entries, [], { ...o, logDir: "/Volumes/Builds/logs" })).toThrow(/cannot use \/Volumes/);
    expect(() => render("demo", entries, [], { ...o, envFiles: ["/Users/ana/Desktop/env"] })).toThrow(/Desktop/);
    expect(render("demo", [{ ...entries[0], cwd: "/Users/ana/work/demo" } as Entry], [], o).files).toHaveLength(1);
    expect(render("demo", [{ ...entries[0], cwd: "/Volumes/x" } as Entry], [], opts("systemd", t)).files).toHaveLength(
      2,
    );
  });

  test("cron: one managed block, other lines kept, the listener listed as unmanaged", () => {
    const t = stubs();
    writeFileSync(t.tab, "0 3 * * * /usr/local/bin/backup\n");
    const o = opts("cron", t);
    const plan = render("demo", entries, services, o);
    expect(plan.unmanaged).toEqual(["demo-urgent-listen: cd /srv/demo && bun kit/core/autopilot/src/main.ts listen"]);
    expect(check(plan, o)).toEqual(["crontab block missing"]);
    expect(install(plan, o)).toEqual(["crontab block written"]);
    const tab = readFileSync(t.tab, "utf8");
    expect(tab.startsWith("0 3 * * * /usr/local/bin/backup\n# >>> kit-autopilot product=demo")).toBe(true);
    expect(tab).toContain("13 1,7,13,19 * * * cd '/srv/demo'");
    expect(tab).toContain("45 2 * * * cd '/srv/demo'");
    expect(check(plan, o)).toEqual([]);
    expect(install(plan, o)).toEqual([]);
    // The machine moved to summer time: the block differs until it is installed again.
    expect(check(render("demo", entries, services, { ...o, offsetMin: 120 }), o)).toEqual(["crontab block differs"]);
    install(render("demo", entries, services, { ...o, offsetMin: 120 }), o);
    expect(readFileSync(t.tab, "utf8").match(/kit-autopilot product=demo/g)).toHaveLength(2);
  });
});

test("the CLI reads the product's schedule (cron, dry)", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-os-timers-cli-"));
  writeFileSync(
    join(dir, "kit.config.ts"),
    `export default { autopilot: { product: "demo", stateDir: ${JSON.stringify(join(dir, "state"))}, jobs: [{ id: "bugfix", kind: "bugfix", schedule: "daily 04:13" }] } };\n`,
  );
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "os-timers.ts"), "--kind", "cron", "--repo", dir, "--json"], {
    env: { ...process.env, TZ: "UTC" },
  });
  const j = JSON.parse(r.stdout.toString());
  expect(j.status).toBe("ok");
  expect(j.data.plan.block).toContain(`13 4 * * * cd '${dir}' && export PATH=`);
  expect(j.data.plan.block).toContain("bun kit/core/autopilot/src/main.ts run bugfix");
  expect(j.data.plan.block).toContain("bun kit/core/autopilot/src/main.ts report digest");
});

describe("default kind per operating system", () => {
  test("Linux with systemd, macOS launchd, other Unix cron; native Windows points to WSL2 instead of a crontab", () => {
    expect(defaultKind("linux", true)).toBe("systemd");
    expect(defaultKind("linux", false)).toBe("cron");
    expect(defaultKind("darwin", false)).toBe("launchd");
    expect(defaultKind("freebsd", false)).toBe("cron");
    expect(() => defaultKind("win32", false)).toThrow(WINDOWS_HINT);
    expect(WINDOWS_HINT).toContain("WSL2");
  });
});
