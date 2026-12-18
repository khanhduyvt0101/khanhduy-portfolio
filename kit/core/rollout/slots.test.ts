import { expect, spyOn, test } from "bun:test";
import { type CliHost, slotsCli, systemHost } from "./slots-cli.ts";
import { type SlotsConfig } from "./src/index.ts";

const image = "sha256:" + "a".repeat(64);
const env = "prod";
const waits = { apiHealthy: 3, botReady: 3, botActive: 3, edge: 0, edgeRoute: 3 };
const system = { driver: "systemd", link: "current", unit: "example@{env}-{color}", waits } as const;
const compose = {
  driver: "compose" as const,
  compose: ["sh", "deploy/compose.sh", "{env}"],
  service: "server-{color}",
  container: "example-server-{color}",
  imageVar: "APP_IMAGE",
  health: { container: true as const },
  waits,
};
const health = { url: "http://example/health", unix: "{root}/{env}-{color}.sock", release: true };
const components = {
  api: { ...system, strategy: "traffic", health, edge: { url: "http://example/edge", host: "{edgeHost}" } },
  bot: {
    ...system,
    strategy: "lease",
    ready: ["{bun}", "{dir}/ready", "{env}-{color}"],
    active: ["{bun}", "{dir}/ready", "{env}-{color}", "--active"],
    owners: ["owners"],
  },
  worker: { ...system, unit: "example@{env}", strategy: "restart", health },
  server: { ...compose, strategy: "traffic", watchService: "api" },
  engine: { ...compose, strategy: "drain", drain: ["drain", "{color}"], drainDone: ["empty", "{color}"] },
  single: { ...compose, strategy: "restart", service: "server", container: "example-server" },
} satisfies SlotsConfig["components"];

function fake(component: keyof typeof components, color = "blue") {
  const c = components[component];
  const docker = c.driver === "compose";
  const config: SlotsConfig = {
    project: "example",
    envs: { prod: { root: "/srv/example", watch: true, observe: 10, vars: { edgeHost: "example" } } },
    components: { [component]: c },
  };
  const name = (slot: string) => (docker ? c.container : c.unit).replace("{env}", env).replace("{color}", slot);
  const old = name(color),
    next = name(color === "blue" ? "green" : "blue");
  const running = new Map([[old, docker ? "old" : "/r/old"]]);
  const calls: string[] = [],
    logs: string[] = [],
    polls: number[] = [];
  let tick: (() => void) | undefined,
    clock = 0,
    edgePolls = 0;
  const m = {
    link: "/r/old",
    bad: false,
    errors: 0,
    owners: () => 1,
    failActive: false,
    failRestore: false,
    wrongImage: false,
    summary: "",
    missing: "",
    config,
    running,
    calls,
    logs,
    polls,
    old,
    next,
  };
  const host: CliHost = {
    read: () => JSON.stringify(config),
    write: (_, s) => {
      m.summary = s;
    },
    has: (t) => t !== m.missing,
    bun: "bun",
    log: (s) => logs.push(s),
    now: () => clock,
    sleep: async (ms) => {
      const end = clock + ms;
      while (tick && clock + 500 <= end) {
        clock += 500;
        tick();
        await Bun.sleep(0);
      }
      clock = end;
    },
    every(ms, fn) {
      expect(ms).toBe(500);
      tick = fn;
      return () => {
        tick = undefined;
      };
    },
    async owners() {
      polls.push(clock);
      return m.owners();
    },
    link: () => m.link,
    setLink: (path, dir) => {
      calls.push("link " + path + " " + dir);
      m.link = dir ?? "";
    },
    inspect({ name }) {
      const artifact = running.get(name);
      return artifact ? { id: "id-" + name, artifact, healthy: !m.bad || artifact === "old" } : null;
    },
    async run(args, vars) {
      calls.push(args.join(" "));
      const [tool, verb] = args;
      const unit = args.at(-1)!;
      if (tool === "systemctl") {
        if (verb === "start" || verb === "restart") {
          if (m.failRestore && m.link === "/r/old") return false;
          running.set(unit, m.link);
        }
        if (verb === "stop") running.delete(unit);
      }
      if (tool === "docker" && verb === "stop") running.delete(unit);
      if (tool === "sh") running.set("example-" + unit, m.wrongImage ? "wrong" : vars!.APP_IMAGE!);
      if (tool === "bun") {
        const target = "example@" + args[2];
        if (!running.has(target) || (m.bad && target === next)) return false;
        return unit !== "--active" || (running.size === 1 && !(m.failActive && target === next));
      }
      return true;
    },
    async health(url, release, unix, host) {
      if (url.endsWith("/edge")) {
        calls.push("edge " + host);
        const first = running.get(name("blue")) ?? running.get(name("green"));
        return ++edgePolls > 1 && first === "/r/" + release;
      }
      const unit = name(unix!.endsWith("green.sock") ? "green" : "blue");
      const dir = running.get(unit);
      return !!dir && (!release || dir === "/r/" + release) && !(m.bad && dir === "/r/new");
    },
    async errors(project, release, since, service) {
      calls.push(["watch", project, release, since, service].join(" "));
      return { checked: true, errors: m.errors, detail: "events" };
    },
  };
  const cli = (...extra: string[]) => slotsCli(["--config", "deploy/slots.json", env, component, ...extra], host);
  const deploy = (...extra: string[]) =>
    cli("--release", "new", docker ? "--image" : "--dir", docker ? image : "/r/new", "--summary", "result", ...extra);
  return Object.assign(m, { host, cli, deploy, result: () => JSON.parse(m.summary), clock: () => clock });
}

test("traffic starts idle green on the linked release before stopping blue", async () => {
  const m = fake("api");
  expect(await m.deploy()).toBe(0);
  expect([...m.running]).toEqual([[m.next, "/r/new"]]);
  expect(m.calls[0]).toBe("link /srv/example/current /r/new");
  expect(m.calls.indexOf("systemctl start " + m.next)).toBeLessThan(m.calls.indexOf("systemctl stop " + m.old));
  expect(m.result()).toMatchObject({
    previous: "old",
    current: "new",
    outcome: "deployed",
    component: "api",
    strategy: "traffic",
    env,
    seconds: { start: 0, switch: 1, observe: 9 },
  });
  expect(m.logs.at(-1)).toBe("api: deployed (green live)");
});
test("blue waits for the edge to route to the new release before green stops", async () => {
  const m = fake("api", "green");
  expect(await m.deploy()).toBe(0);
  expect(m.calls.filter((x) => x === "edge example")).toHaveLength(2);
  expect(m.calls.lastIndexOf("edge example")).toBeLessThan(m.calls.indexOf("systemctl stop " + m.old));
  expect([...m.running.keys()]).toEqual([m.next]);
});
test("an unhealthy candidate leaves the old color serving", async () => {
  const m = fake("api");
  m.bad = true;
  expect(await m.deploy()).toBe(5);
  expect(m.calls).not.toContain("systemctl stop " + m.old);
  expect([...m.running]).toEqual([[m.old, "/r/old"]]);
  expect(m.link).toBe("/r/old");
});
for (const component of ["api", "server", "worker", "single"] as const)
  test(component + " restores the previous artifact on watch errors", async () => {
    const m = fake(component);
    m.errors = 9;
    expect(await m.deploy()).toBe(5);
    expect([...m.running]).toEqual([[m.old, component === "server" || component === "single" ? "old" : "/r/old"]]);
    expect(m.result()).toMatchObject({ outcome: "rolled-back", previous: "old", current: "old" });
    if (component === "server") expect(m.calls).toContain("watch example new 0 api");
  });
test("lease starts passive and takes ownership only after the old unit stops", async () => {
  const m = fake("bot", "green");
  expect(await m.deploy()).toBe(0);
  const stop = m.calls.indexOf("systemctl stop " + m.old);
  expect(m.calls.indexOf("bun /r/new/ready prod-blue")).toBeLessThan(stop);
  expect(m.calls.indexOf("bun /r/new/ready prod-blue --active")).toBeGreaterThan(stop);
  expect([...m.running.keys()]).toEqual([m.next]);
  expect(m.polls).toContain(9500);
  expect(m.result().maxOwners).toBe(1);
});
test("lease activity timeout hands ownership back", async () => {
  const m = fake("bot");
  m.failActive = true;
  expect(await m.deploy()).toBe(5);
  expect(m.clock()).toBe(3000);
  expect([...m.running]).toEqual([[m.old, "/r/old"]]);
  expect(m.calls).toContain("bun /r/old/ready prod-blue --active");
});
test("a half-second overlap between health polls forces rollback", async () => {
  const m = fake("bot");
  m.owners = () => (m.clock() === 1500 ? 2 : 1);
  expect(await m.deploy()).toBe(5);
  expect(m.result().maxOwners).toBe(2);
  expect([...m.running.keys()]).toEqual([m.old]);
});
test("already running does not restart", async () => {
  const m = fake("bot");
  expect(await m.cli("--release", "old", "--dir", "/r/old")).toBe(0);
  expect(m.calls).toEqual(["bun /r/old/ready prod-blue --active"]);
  expect(m.logs.at(-1)).toContain("unchanged");
});
test("compose checks image identity as well as health", async () => {
  const m = fake("server");
  expect(await m.deploy()).toBe(0);
  expect([...m.running]).toEqual([[m.next, image]]);
  const bad = fake("server");
  bad.wrongImage = true;
  expect(await bad.deploy()).toBe(5);
  expect([...bad.running]).toEqual([[bad.old, "old"]]);
});
test("restart restores the link and restarts again on failed health", async () => {
  const m = fake("worker");
  m.bad = true;
  expect(await m.deploy()).toBe(5);
  expect(m.calls.filter((x) => x.startsWith("systemctl restart"))).toHaveLength(2);
  expect(m.link).toBe("/r/old");
});
test("a failed restore is distinct from a rollback", async () => {
  const m = fake("api");
  m.errors = 4;
  m.failRestore = true;
  expect(await m.deploy()).toBe(1);
  expect(m.result().outcome).toBe("failed");
  expect(m.running.has(m.next)).toBe(true);
});
test("drain schedules removal by immutable id and refuses to reuse a busy slot", async () => {
  const m = fake("engine");
  expect(await m.deploy()).toBe(0);
  expect(m.calls).toContain("drain blue");
  expect(m.calls.at(-1)).toContain("systemd-run --collect");
  expect(m.calls.at(-1)).toContain("id-" + m.old + " 28800 empty blue");
  expect([...m.running.keys()]).toEqual([m.old, m.next]);
  const count = m.calls.length;
  expect(await m.deploy()).toBe(4);
  expect(m.calls).toHaveLength(count);
});
test("drain observation failure retires only the candidate", async () => {
  const m = fake("engine");
  m.errors = 9;
  expect(await m.deploy()).toBe(5);
  expect(m.calls).toContain("drain green");
  expect(m.calls).not.toContain("drain blue");
});
test("dry run and status only read state", async () => {
  const m = fake("engine");
  expect(await m.deploy("--dry-run")).toBe(0);
  expect(m.logs.join(" ")).toContain("systemd-run --collect");
  expect(await m.cli("--status")).toBe(0);
  expect(m.logs).toContain("engine: blue old");
  expect(m.calls).toEqual([]);
  expect(m.summary).toBe("");
  expect(m.clock()).toBe(0);
});
test("bad config and usage exit 2, missing tool exits 3", async () => {
  const m = fake("api");
  expect(await m.cli("--release", "new")).toBe(2);
  m.missing = "systemctl";
  expect(await m.deploy()).toBe(3);
  for (const patch of [
    { health: {} },
    { unit: "shared" },
    { link: "../current" },
    { strategy: "lease" },
    { waits: { edge: -1 } },
    { edge: { url: "http://{unknown}" } },
  ]) {
    m.config.components.api = { ...components.api, ...patch } as typeof components.api;
    expect(await m.deploy()).toBe(2);
  }
  expect(m.calls).toEqual([]);
});

test("owner sampling stays on while the old color takes back the lease", async () => {
  const m = fake("bot");
  m.errors = 4;
  m.owners = () => (m.calls.includes("systemctl start " + m.old) && m.running.size === 2 ? 2 : 1);
  expect(await m.deploy()).toBe(5);
  expect(m.result().maxOwners).toBe(2);
  expect(m.calls).toContain("bun /r/old/ready prod-blue --active");
});

test("a failed first deployment cannot report a successful restore", async () => {
  const m = fake("server");
  m.running.clear();
  m.bad = true;
  expect(await m.deploy()).toBe(1);
  expect(m.running.size).toBe(0);
  expect(m.result().previous).toBeNull();
});

test("transitional units are running but unhealthy", () => {
  const show = spyOn(Bun, "spawnSync");
  try {
    for (const state of ["activating", "deactivating", "reloading"]) {
      show.mockReturnValue({
        success: true,
        stdout: Buffer.from(`ActiveState=${state}\nInvocationID=id`),
      } as Bun.SyncSubprocess);
      const host = { ...systemHost, link: () => "/r/new" };
      expect(host.inspect({ driver: "systemd", name: "example" })).toEqual({
        artifact: "/r/new",
        id: "id",
        healthy: false,
      });
    }
  } finally {
    show.mockRestore();
  }
});

test("rollback stops and disables an activating candidate without inspecting it", async () => {
  const m = fake("api");
  m.errors = 9;
  const inspect = m.host.inspect;
  let inspected = false;
  m.host.inspect = (target) => {
    if (target.name === m.next && m.running.has(m.next)) {
      inspected = true;
      return { artifact: "/r/new", id: "activating", healthy: false };
    }
    return inspect(target);
  };
  expect(await m.deploy()).toBe(5);
  expect(inspected).toBe(false);
  expect(m.calls).toContain("systemctl stop " + m.next);
  expect(m.calls).toContain("systemctl disable --quiet " + m.next);
  expect([...m.running]).toEqual([[m.old, "/r/old"]]);
});

test("slow owner probe skips overlapping ticks and a good count resets misses", async () => {
  const m = fake("bot");
  let release: (() => void) | undefined;
  const sleep = m.host.sleep;
  m.host.sleep = async (ms) => {
    await sleep(ms);
    if (m.clock() === 1500) release?.();
  };
  m.host.owners = async () => {
    m.polls.push(m.clock());
    if (m.clock() === 500) {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      throw Error("timeout");
    }
    return [2000, 3000, 3500].includes(m.clock()) ? NaN : 1;
  };
  expect(await m.deploy()).toBe(0);
  expect(m.polls).not.toContain(1000);
  expect(m.polls).toContain(2500);
});

test("a later good sample cannot clear an observed overlap during startup", async () => {
  const m = fake("bot");
  m.owners = () => (m.polls.length === 1 ? 2 : 1);
  expect(await m.deploy()).toBe(5);
  expect(m.result().maxOwners).toBe(2);
  expect(m.calls).not.toContain("systemctl stop " + m.old);
});

test("three consecutive owner misses force rollback", async () => {
  const m = fake("bot");
  m.owners = () => {
    if (m.clock() === 1000) throw Error("probe failed");
    return [500, 1500].includes(m.clock()) ? NaN : 1;
  };
  expect(await m.deploy()).toBe(5);
  expect([...m.running.keys()]).toEqual([m.old]);
});

test("owner probes kill a stalled process and reject malformed output", async () => {
  for (const code of ['console.log("1x")', "console.log(1); process.exit(1)", "console.log(1); await Bun.sleep(3000)"])
    expect(await systemHost.owners([process.execPath, "-e", code])).toBeNaN();
});

test("pinned health rejects mismatched release directories before tool checks", async () => {
  const m = fake("worker");
  m.missing = "systemctl";
  expect(await m.cli("--release", "new", "--dir", "/r/other")).toBe(2);
  expect(m.calls).toEqual([]);
  m.config.components.worker = { ...components.worker, health: { ...health, release: false } };
  m.missing = "";
  expect(await m.cli("--release", "new", "--dir", "/r/other")).toBe(0);
});

test("rollback pins only SHA directory names before and after handoff", async () => {
  for (const previous of ["old", "abc1234"])
    for (const bad of [false, true]) {
      const m = fake("api");
      m.link = "/r/" + previous;
      m.running.set(m.old, m.link);
      m.bad = bad;
      m.errors = 9;
      const pins: (string | undefined)[] = [];
      const check = m.host.health;
      m.host.health = async (...args) => {
        if (args[2]?.endsWith("blue.sock")) pins.push(args[1]);
        return check(...args);
      };
      expect(await m.deploy()).toBe(5);
      expect(pins).toEqual([previous === "old" ? undefined : previous]);
    }
});

test("drain stops an unhealthy candidate directly", async () => {
  const m = fake("engine");
  m.bad = true;
  expect(await m.deploy()).toBe(5);
  expect(m.calls).not.toContain("drain green");
  expect([...m.running.keys()]).toEqual([m.old]);
});

test("failed rollback drain falls back to stopping the candidate", async () => {
  const m = fake("engine");
  m.errors = 9;
  const run = m.host.run;
  m.host.run = async (args, vars) => (await run(args, vars)) && args[0] !== "drain";
  expect(await m.deploy()).toBe(5);
  expect(m.calls).toContain("drain green");
  expect([...m.running.keys()]).toEqual([m.old]);
});

test("summary write failures log one line and preserve the switch outcome", async () => {
  for (const errors of [0, 9]) {
    const m = fake("api");
    m.errors = errors;
    m.host.write = () => {
      throw Error("disk\nfull");
    };
    expect(await m.deploy()).toBe(errors ? 5 : 0);
    expect(m.logs.filter((line) => line.includes("summary"))).toEqual(["summary write failed: Error: disk full"]);
  }
});

test("observation is capped at 240 seconds in both inputs", async () => {
  const m = fake("api");
  expect(await m.deploy("--observe", "241")).toBe(2);
  m.config.envs.prod!.observe = 241;
  expect(await m.deploy("--observe", "1")).toBe(2);
  expect(m.calls).toEqual([]);
  m.config.envs.prod!.observe = 240;
  expect(await m.deploy("--observe", "240", "--dry-run")).toBe(0);
});

test("compose needs an image ID and the wrapper executable", async () => {
  const m = fake("server");
  m.missing = "sh";
  expect(await m.cli("--release", "new", "--image", "example:latest")).toBe(2);
  expect(await m.deploy()).toBe(3);
  expect(m.calls).toEqual([]);
});

test("slot names must be safe and release-independent in every environment", async () => {
  for (const key of ["unit", "service", "container"]) {
    const component = key === "unit" ? "api" : "server";
    const m = fake(component);
    for (const value of ["{dir}", "{release}", "{prefix}"]) {
      for (const prefix of ["-option", "two words", "a/b", "a$"]) {
        m.config.envs.prod!.vars!.prefix = "valid";
        m.config.envs.other = { root: "/srv/other", vars: { prefix, edgeHost: "example" } };
        m.config.components[component] = { ...components[component], [key]: value + "-{color}" };
        expect(await m.deploy()).toBe(2);
      }
    }
    expect(m.calls).toEqual([]);
  }
});
