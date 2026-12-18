import { readFileSync, readlinkSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkHealth, errorsSince, parseSlotsConfig, type SlotHost, slotStatus, switchSlot } from "./src/index.ts";

const output = (argv: string[], timeout = 10000) => {
  const r = Bun.spawnSync(argv, { timeout });
  if (!r.success) throw Error(r.stderr.toString().trim() || argv[0] + " failed");
  return r.stdout.toString().trim();
};
export const systemHost: SlotHost = {
  bun: process.execPath,
  link(path) {
    try {
      return resolve(dirname(path), readlinkSync(path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
  setLink(path, dir) {
    if (!dir) {
      if (this.link(path)) unlinkSync(path);
      return;
    }
    const tmp = path + "." + process.pid;
    symlinkSync(dir, tmp);
    renameSync(tmp, path);
  },
  inspect({ driver, name, link }) {
    if (driver === "systemd") {
      const props = output(["systemctl", "show", name, "-p", "ActiveState,InvocationID,MainPID"]);
      const state = Object.fromEntries(props.split("\n").map((line) => line.split("=")));
      if (["inactive", "failed"].includes(state.ActiveState!)) return null;
      if (!["active", "activating", "deactivating", "reloading"].includes(state.ActiveState!))
        throw Error(`${name} is ${state.ActiveState}`);
      let artifact = this.link(link!);
      try {
        const cwd = readlinkSync("/proc/" + state.MainPID + "/cwd");
        if (artifact && dirname(cwd) === dirname(artifact)) artifact = cwd;
      } catch {
        /* The unit may have no readable main process. */
      }
      return { id: state.InvocationID!, artifact, healthy: state.ActiveState === "active" };
    }
    try {
      const [info] = JSON.parse(output(["docker", "container", "inspect", name]));
      return info.State.Running
        ? { id: info.Id, artifact: info.Image, healthy: info.State.Health?.Status === "healthy" }
        : null;
    } catch (error) {
      if (/no such (container|object)/i.test(String(error))) return null;
      throw error;
    }
  },
  async run(argv, vars, timeout) {
    // Let owner sampling continue while a unit starts or stops.
    try {
      const proc = Bun.spawn(argv, { timeout, env: { ...process.env, ...vars }, stdout: "ignore", stderr: "inherit" });
      return (await proc.exited) === 0;
    } catch {
      return false;
    }
  },
  async owners(argv) {
    const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", timeout: 450, killSignal: "SIGKILL" });
    const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    const n = code === 0 ? stdout.trim() : "";
    return /^\d+$/.test(n) ? Number(n) : NaN;
  },
  every(ms, sample) {
    const id = setInterval(sample, ms);
    return () => clearInterval(id);
  },
  async health(url, release, unix, host) {
    const request = (async (input, init) => {
      const headers = new Headers(init?.headers);
      if (host) headers.set("host", host);
      return fetch(input, { ...init, headers, unix } as RequestInit & { unix?: string });
    }) as typeof fetch;
    return (await checkHealth(url, { release, fetch: request })).ok;
  },
  errors: (project, release, since, service) => errorsSince(project, release, since, fetch, { service }),
  now: Date.now,
  sleep: (ms) => Bun.sleep(ms),
  log: (line) => console.log(line),
};

export interface CliHost extends SlotHost {
  read(path: string): string;
  write(path: string, data: string): void;
  has(tool: string): boolean;
}
export async function slotsCli(args: string[], host: CliHost): Promise<number> {
  let code = 2;
  try {
    const str = { type: "string" } as const,
      bool = { type: "boolean" } as const;
    const flags = {
      config: str,
      release: str,
      dir: str,
      image: str,
      observe: str,
      summary: str,
      "dry-run": bool,
      status: bool,
    };
    const { values: v, positionals } = parseArgs({ args, allowPositionals: true, options: flags });
    const [env, component, ...extra] = positionals;
    if (!v.config || !env || extra.length || (!component && !v.status))
      throw Error("expected --config FILE ENV COMPONENT");
    const config = parseSlotsConfig(JSON.parse(host.read(v.config)));
    if (!Object.hasOwn(config.envs, env)) throw Error("unknown environment");
    const observe = v.observe === undefined ? undefined : Number(v.observe);
    if (observe !== undefined && (!v.observe?.trim() || !Number.isFinite(observe) || observe < 0 || observe > 240))
      throw Error("invalid --observe");
    for (const name of component ? [component] : Object.keys(config.components)) {
      if (!Object.hasOwn(config.components, name)) throw Error("unknown component");
      const c = config.components[name]!;
      const system = c.driver === "systemd";
      if (
        !v.status &&
        (!v.release?.trim() ||
          (system ? !v.dir?.trim() || v.image !== undefined : !v.image?.startsWith("sha256:") || v.dir !== undefined))
      )
        throw Error("expected --release and " + (system ? "--dir" : "--image"));
      const dir = v.dir && resolve(v.dir);
      const h = c.health;
      if (!v.status && dir && h && "url" in h && h.release !== false && basename(dir) !== v.release)
        throw Error("--dir must end in --release for pinned health");
      const tools = system ? ["systemctl"] : ["docker", c.compose![0]!];
      if (!v.status && c.strategy === "drain") tools.push("systemd-run");
      for (const tool of tools)
        if (!host.has(tool)) {
          host.log("missing " + tool);
          return 3;
        }
      const options = {
        config,
        host,
        env,
        component: name,
        release: v.release ?? "",
        dir,
        image: v.image,
        observe,
        dryRun: v["dry-run"],
      };
      code = 1;
      if (v.status) {
        for (const s of slotStatus(options)) host.log(`${name}: ${s.color} ${s.artifact}`);
        continue;
      }
      const r = await switchSlot(options).catch((error) => ({
        component: name,
        env,
        strategy: c.strategy,
        previous: null,
        current: null,
        outcome: "failed",
        detail: String(error),
        maxOwners: 0,
        seconds: { start: 0, switch: 0, observe: 0 },
      }));
      try {
        if (v.summary && !options.dryRun) host.write(v.summary, JSON.stringify(r) + "\n");
      } catch (error) {
        host.log(`summary write failed: ${error}`.replace(/[\r\n]+/g, " "));
      }
      host.log(`${name}: ${r.outcome} (${r.detail.replaceAll("\n", " ")})`);
      return r.outcome === "failed" ? 1 : r.outcome === "rolled-back" ? 5 : r.outcome === "refused" ? 4 : 0;
    }
    return 0;
  } catch (error) {
    host.log(String(error));
    return code;
  }
}
if (import.meta.main) {
  const host = {
    ...systemHost,
    read: (path: string) => readFileSync(path, "utf8"),
    write: writeFileSync,
    has: (tool: string) => !!Bun.which(tool),
  };
  process.exit(await slotsCli(Bun.argv.slice(2), host));
}
