import { basename, join } from "node:path";
import { cohortRollout } from "./cohorts.ts";
import type { ErrorCheck } from "./rollout.ts";

const defaults = { apiHealthy: 60, botReady: 90, botActive: 45, edge: 4000, edgeRoute: 20, drainHours: 8 };
type Environment = { root: string; observe?: number; watch?: boolean; vars?: Record<string, string> };
type Component = {
  driver: "systemd" | "compose";
  strategy: "traffic" | "lease" | "drain" | "restart";
  unit?: string;
  link?: string;
  compose?: string[];
  service?: string;
  container?: string;
  imageVar?: string;
  health?: { url: string; unix?: string; release?: boolean } | { container: true };
  edge?: { url: string; host?: string };
  ready?: string[];
  active?: string[];
  owners?: string[];
  drain?: string[];
  drainDone?: string[];
  watchService?: string;
  maxErrors?: number;
  waits?: Partial<typeof defaults>;
};
export interface SlotsConfig {
  project: string;
  envs: Record<string, Environment>;
  components: Record<string, Component>;
}

const object = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
const word = (v: unknown): v is string => typeof v === "string" && !!v.trim() && !v.includes("\0");
const nonnegative = (v: unknown) => Number.isFinite(v) && Number(v) >= 0;
const command = (v: unknown) => Array.isArray(v) && v.length && v.every(word);
const fields = (v: object, allowed: string) => Object.keys(v).every((k) => allowed.split(" ").includes(k));
const template = /\{([\w.-]+)\}/g;
const expand = (s: string, vars: Record<string, string>) => s.replace(template, (_, k) => vars[k]!);
const builtins = "env color dir release bun root".split(" ");
export function parseSlotsConfig(input: unknown): SlotsConfig {
  const config = input as SlotsConfig;
  if (
    !object(config) ||
    !word(config.project) ||
    !object(config.envs) ||
    !object(config.components) ||
    !Object.keys(config.envs).length ||
    !Object.keys(config.components).length ||
    !fields(config, "project envs components")
  )
    throw Error("expected project, envs and components");
  for (const [name, e] of Object.entries(config.envs)) {
    if (
      !word(name) ||
      !object(e) ||
      !fields(e, "root observe watch vars") ||
      !word(e.root) ||
      !e.root.startsWith("/") ||
      (e.observe !== undefined && (!nonnegative(e.observe) || e.observe > 240)) ||
      (e.watch !== undefined && typeof e.watch !== "boolean") ||
      (e.vars !== undefined &&
        (!object(e.vars) ||
          Object.entries(e.vars).some(([k, v]) => !/^[\w.-]+$/.test(k) || builtins.includes(k) || !word(v))))
    )
      throw Error(`invalid environment ${name}`);
  }
  for (const [name, c] of Object.entries(config.components)) {
    const bad = (key: string): never => {
      throw Error(`invalid ${name}: ${key}`);
    };
    if (!word(name) || !object(c) || !["traffic", "lease", "restart", "drain"].includes(c.strategy)) bad("strategy");
    const keys = "driver strategy health watchService maxErrors waits";
    const extra = { traffic: "edge", lease: "ready active owners", drain: "drain drainDone", restart: "" }[c.strategy];
    const system = c.driver === "systemd";
    if (
      (!system && c.driver !== "compose") ||
      !fields(c, keys + " " + extra + " " + (system ? "unit link" : "compose service container imageVar"))
    )
      bad("driver or fields");
    const slot = (v: unknown) =>
      word(v) &&
      !/\{(dir|release)\}/.test(v) &&
      v.includes("{color}") === (c.strategy !== "restart") &&
      Object.entries(config.envs).every(([env, e]) =>
        /^(?!-)[\w@.:-]+$/.test(expand(v, { ...e.vars, env, color: "blue", root: e.root, bun: process.execPath })),
      );
    if (system) {
      if (!slot(c.unit) || !word(c.link) || /\{(color|dir|release)\}/.test(c.link)) bad("unit/link");
    } else if (
      !command(c.compose) ||
      !slot(c.service) ||
      !slot(c.container) ||
      !word(c.imageVar) ||
      !/^[a-z_]\w*$/i.test(c.imageVar)
    )
      bad("compose");
    if (
      c.strategy === "lease" &&
      (!command(c.ready) || !command(c.active) || (c.owners !== undefined && !command(c.owners)))
    )
      bad("lease probes");
    if (c.strategy === "drain" && (!command(c.drain) || !command(c.drainDone))) bad("drain probes");
    if (c.link)
      for (const [env, e] of Object.entries(config.envs)) {
        const file = expand(c.link, { ...e.vars, env });
        if (!/^[\w.-]+$/.test(file) || [".", ".."].includes(file)) bad("link");
      }
    const url = (v: unknown) =>
      word(v) &&
      Object.entries(config.envs).every(([env, e]) => {
        const vars = { ...e.vars, env, root: e.root, color: "blue", release: "example", dir: "/example", bun: "bun" };
        const value = expand(v, vars);
        return /^https?:\/\//.test(value) && URL.canParse(value);
      });
    const h = c.health;
    if (h !== undefined || c.strategy !== "lease") {
      if (
        !h ||
        !object(h) ||
        ("container" in h
          ? system || h.container !== true || !fields(h, "container")
          : !fields(h, "url unix release") ||
            !url(h.url) ||
            (h.unix !== undefined && !word(h.unix)) ||
            (h.release !== undefined && typeof h.release !== "boolean"))
      )
        bad("health");
    }
    const edge = c.edge;
    if (
      edge !== undefined &&
      (!object(edge) || !fields(edge, "url host") || !url(edge.url) || (edge.host !== undefined && !word(edge.host)))
    )
      bad("edge");
    if (
      c.waits !== undefined &&
      (!object(c.waits) ||
        Object.entries(c.waits).some(
          ([k, v]) => !Object.hasOwn(defaults, k) || !nonnegative(v) || (k === "drainHours" && !v),
        ))
    )
      bad("waits");
    if (
      (c.maxErrors !== undefined && (!nonnegative(c.maxErrors) || !Number.isInteger(c.maxErrors))) ||
      (c.watchService !== undefined && !word(c.watchService))
    )
      bad("watch");
    for (const [, key] of JSON.stringify(c).matchAll(template))
      if (key && !builtins.includes(key) && Object.values(config.envs).some((e) => !Object.hasOwn(e.vars ?? {}, key)))
        bad(`unknown variable ${key}`);
  }
  return config;
}

type Target = { driver: Component["driver"]; name: string; link?: string };
type Running = { artifact: string | null; id: string; healthy: boolean };
export interface SlotHost {
  bun: string;
  inspect(target: Target): Running | null;
  link(path: string): string | null;
  setLink(path: string, dir: string | null): void;
  run(argv: string[], env?: Record<string, string>, timeout?: number): Promise<boolean>;
  owners(argv: string[]): Promise<number>;
  every(ms: number, sample: () => void): () => void;
  health(url: string, release?: string, unix?: string, host?: string): Promise<boolean>;
  errors(project: string, release: string, since: number, service: string): Promise<ErrorCheck>;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
}
export interface SlotOptions {
  config: SlotsConfig;
  host: SlotHost;
  env: string;
  component: string;
  release: string;
  dir?: string;
  image?: string;
  observe?: number;
  dryRun?: boolean;
}

function slots({ config, env, component, host, release, dir }: SlotOptions) {
  const c = config.components[component]!;
  const e = config.envs[env]!;
  const link = c.link && join(e.root, expand(c.link, { ...e.vars, env }));
  const colors = c.strategy === "restart" ? ["single"] : ["blue", "green"];
  const slot = (color: string, artifact = dir, version: string | undefined = release) => {
    const vars = { ...e.vars, env, color, root: e.root, dir: artifact ?? "", release: version, bun: host.bun };
    const fmt = (s: string) => expand(s, vars);
    const cmd = (args: string[]) => args.map(fmt);
    const target = { driver: c.driver, name: fmt(c.unit ?? c.container!), link };
    return { color, fmt, cmd, target, inspect: () => host.inspect(target) };
  };
  return { c, e, link, slot, states: colors.map((color) => ({ color, running: slot(color).inspect() })) };
}

export function slotStatus(options: SlotOptions) {
  return slots(options).states.map(({ color, running }) => ({
    color,
    artifact: running?.artifact ? basename(running.artifact) : running ? "unknown" : "stopped",
  }));
}

// The transient job is tied to this container or service invocation. Never force removal on timeout.
const drainLoop = `driver=$1; name=$2; id=$3; max=$4; shift 4; waited=0
until "$@" || [ "$waited" -ge "$max" ]; do sleep 30; waited=$((waited + 30)); done
if [ "$driver" = compose ]; then
  docker stop "$id" && docker rm "$id"
elif [ "$(systemctl show -p InvocationID --value "$name")" = "$id" ]; then
  systemctl disable --now "$name"
fi`;

export async function switchSlot(o: SlotOptions) {
  const { host, component, env, release, dryRun } = o;
  const { c, e, slot, link, states } = slots(o);
  const { strategy } = c;
  const restart = strategy === "restart",
    lease = strategy === "lease",
    drain = strategy === "drain";
  const waits = { ...defaults, ...c.waits };
  const observe = o.observe ?? e.observe ?? 60;
  const live = states.filter((s) => s.running);
  const old = live[0];
  const artifact = (link ? o.dir : o.image)!;
  const prior = old?.running?.artifact ?? (link ? host.link(link) : null);
  const previous = prior ? basename(prior) : null;
  const next = slot(restart ? "single" : old?.color === "blue" ? "green" : "blue");
  const back =
    old || (restart && prior)
      ? slot(old?.color ?? "single", link ? (prior ?? undefined) : undefined, previous ?? "")
      : undefined;
  type Slot = typeof next;
  let maxOwners = 0,
    ownerError = "";
  const seconds = { start: 0, switch: 0, observe: 0 };
  const result = (outcome: "deployed" | "unchanged" | "rolled-back" | "failed" | "refused", detail: string) => ({
    component,
    env,
    strategy,
    previous,
    current: outcome === "failed" ? null : outcome === "deployed" ? basename(artifact) : previous,
    outcome,
    detail,
    maxOwners,
    seconds,
  });
  if (live.length > 1) {
    // A previous drain may still be busy: no idle slot, nothing is touched (exit 4; the next release retries).
    return result("refused", "both colors running, no idle slot");
  }
  if (old && !prior) return result("failed", "cannot identify previous artifact");
  const log = (s: string) => host.log(`${component}: ${dryRun ? "[dry-run] " : ""}${s}`);
  const run = async (args: string[], vars?: Record<string, string>) => {
    log([...(vars ? Object.entries(vars).map((pair) => pair.join("=")) : []), ...args].join(" "));
    if (!dryRun && !(await host.run(args, vars))) throw Error(`${args[0]} failed for ${component}`);
  };
  const probe = async (s: Slot, args: string[], timeout = 10000) => {
    if (!dryRun) return host.run(s.cmd(args), undefined, Math.max(1, timeout));
    log("probe " + s.cmd(args).join(" "));
    return true;
  };
  const healthy = async (s: Slot, image: string, version?: string, active = false) => {
    if (!link) {
      const state = dryRun ? null : s.inspect();
      if (dryRun) log(`check ${s.target.name} image ${image} and health`);
      else if (state?.artifact !== image || (c.health && "container" in c.health && !state.healthy)) return false;
    }
    if (lease && !(await probe(s, active ? c.active! : c.ready!))) return false;
    const h = c.health;
    if (!h || !("url" in h)) return true;
    if (dryRun) {
      log(`check ${s.fmt(h.url)} ${h.unix ? s.fmt(h.unix) : ""} ${version ?? ""}`);
      return true;
    }
    return host.health(s.fmt(h.url), h.release === false ? undefined : version, h.unix && s.fmt(h.unix));
  };
  if (!dryRun && old && prior === artifact && (await healthy(slot(old.color), artifact, release, true)))
    return result("unchanged", `${old.color} already runs ${release}`);
  let restoring = false;
  const guard = () => {
    if (!restoring && ownerError) throw Error(ownerError);
  };
  const until = async (limit: number, label: string, check: (remaining: number) => Promise<boolean>) => {
    const deadline = host.now() + limit * 1000;
    for (;;) {
      guard();
      if (await check(deadline - host.now())) return;
      if (host.now() >= deadline) throw Error(`${label} timed out after ${limit}s`);
      await host.sleep(Math.min(1000, deadline - host.now()));
    }
  };
  const point = (dir: string | null) => {
    if (!link) return;
    log(`${link} -> ${dir ?? "absent"}`);
    if (!dryRun) host.setLink(link, dir);
  };
  const start = async (s: Slot, value: string, version?: string) => {
    if (link) await run(["systemctl", restart ? "restart" : "start", s.target.name]);
    else {
      const up = [...s.cmd(c.compose!), "up", "-d", "--no-deps", "--no-build", "--pull", "never"];
      if (restart) up.push("--force-recreate");
      await run([...up, s.fmt(c.service!)], { [c.imageVar!]: value });
    }
    await until(lease ? waits.botReady : waits.apiHealthy, lease ? "ready" : "health", () =>
      healthy(s, value, version),
    );
  };
  const stop = async (s: Slot) => {
    const name = s.target.name;
    if (link) {
      await run(["systemctl", "stop", name]);
      await run(["systemctl", "disable", "--quiet", name]);
    } else await run(["docker", "stop", "-t", "30", name]);
  };
  const retire = async (s: Slot) => {
    const id = dryRun ? "<id>" : s.inspect()?.id;
    if (!id) throw Error("missing drain identity");
    await run(s.cmd(c.drain!));
    // Busy at the limit: stopped anyway (clients reconnect to the new slot); only this exact instance.
    const args = [
      drainLoop,
      "drain",
      c.driver,
      s.target.name,
      id,
      String(waits.drainHours * 3600),
      ...s.cmd(c.drainDone!),
    ];
    const job = ["systemd-run", "--collect", "--same-dir", `--property=RuntimeMaxSec=${waits.drainHours * 3600 + 600}`];
    await run([...job, "/bin/sh", "-c", ...args.map((a) => a.replaceAll("$", () => "$$"))]);
  };
  let stopped = false;
  const handoff = async (to: Slot, from?: Slot, version?: string) => {
    if (link && !restart) await run(["systemctl", "enable", "--quiet", to.target.name]);
    if (!restart && !drain) {
      const edge = c.edge;
      const route = async () => {
        if (!edge || !version) return;
        if (dryRun) log(`wait for ${to.fmt(edge.url)} to serve ${version}`);
        else
          await until(waits.edgeRoute, "edge", () =>
            host.health(to.fmt(edge.url), version, undefined, edge.host && to.fmt(edge.host)),
          );
      };
      // A first-choice blue can take traffic immediately. Green gets it only after blue exits.
      if (!from) await route();
      else if (strategy === "traffic") {
        if (edge && version && to.color === "blue") await route();
        else if (dryRun) log(`wait ${waits.edge} ms for routing`);
        else await host.sleep(waits.edge);
      }
      guard();
      if (from) {
        stopped = true;
        await stop(from);
        if (to.color === "green") await route();
      }
    }
    if (lease) await until(waits.botActive, "active", (ms) => probe(to, c.active!, ms));
    guard();
  };
  let cancel = () => {};
  let misses = 0;
  let pending: Promise<number | undefined> | undefined;
  const sample = async () => {
    try {
      const count = await host.owners(next.cmd(c.owners!));
      if (!Number.isSafeInteger(count) || count < 0) throw Error("invalid owner count");
      misses = 0;
      maxOwners = Math.max(maxOwners, count);
      ownerError = maxOwners > 1 ? `${maxOwners} gateway owners` : "";
      return count;
    } catch (error) {
      if (++misses >= 3 && !ownerError) ownerError = String(error);
    }
  };
  const poll = () =>
    (pending ??= sample().finally(() => {
      pending = undefined;
    }));
  let phase: keyof typeof seconds = "start",
    since = host.now();
  const finish = (nextPhase: keyof typeof seconds) => {
    const now = host.now();
    seconds[phase] = (now - since) / 1000;
    phase = nextPhase;
    since = now;
  };
  const rollback = async () => {
    finish(phase);
    restoring = true;
    try {
      point(prior);
      const pin = link && previous && /^[0-9a-f]{7,40}$/.test(previous) ? previous : undefined;
      if ((restart && prior) || stopped) {
        if (!prior || !back) return false;
        await start(back, prior, pin);
        if (c.owners) await poll();
        await handoff(back, link || next.inspect() ? next : undefined, pin);
      } else {
        if (link || next.inspect()) {
          if (drain && phase !== "start") await retire(next).catch(() => stop(next));
          else await stop(next);
        }
        if (!back || !prior || !back.inspect() || !(await healthy(back, prior, pin, true))) return false;
      }
      if (c.owners) await until(waits.botActive, "single owner", async () => (await poll()) === 1);
      return true;
    } catch (error) {
      log(`rollback failed: ${error}`);
      return false;
    }
  };
  try {
    point(artifact);
    if (c.owners) {
      if (dryRun) log("poll every 500 ms: " + next.cmd(c.owners).join(" "));
      else {
        cancel = host.every(500, poll);
        void poll();
      }
    }
    guard();
    await start(next, artifact, release);
    if (c.owners && !dryRun) await poll();
    guard();
    finish("switch");
    if (dryRun) {
      await handoff(next, back, release);
      log(`observe health for ${observe}s${e.watch ? " and check watch errors" : ""}, restore ${previous} on failure`);
      if (drain && back) await retire(back);
      return result("unchanged", "dry run");
    }
    const r = await cohortRollout({
      name: component,
      release,
      canary: 0,
      stages: [100],
      waitMs: 0,
      observeMs: Math.max(1, observe * 1000),
      pollMs: 5000,
      maxErrors: c.maxErrors ?? 3,
      now: () => host.now(),
      sleep: async (ms) => {
        if (!c.owners) return host.sleep(ms);
        const end = host.now() + ms;
        while (!ownerError && host.now() < end) await host.sleep(Math.min(500, end - host.now()));
      },
      log,
      driver: {
        units: () => ["*"],
        async move() {
          try {
            await handoff(next, back, release);
            finish("observe");
            return { ok: true, detail: `${next.color} live` };
          } catch (error) {
            return { ok: false, detail: String(error) };
          }
        },
        rollback,
        promote: () => {},
      },
      health: async () => ({
        ok: (await healthy(next, artifact, release, phase === "observe")) && !ownerError,
        detail: ownerError || `${next.color} health`,
      }),
      errors: e.watch
        ? (since) => host.errors(o.config.project, release, since, next.fmt(c.watchService ?? component))
        : undefined,
      check: async () => {
        await pending;
        return ownerError ? [ownerError] : [];
      },
    });
    if (r.outcome !== "deployed") return result(r.rollbackFailed ? "failed" : "rolled-back", r.detail);
    finish("observe");
    // Drain is irreversible. Keep the previous slot accepting work until all checks pass.
    if (drain && back) {
      try {
        await retire(back);
      } catch (error) {
        return result("failed", `both slots retained: ${error}`);
      }
    }
    return result("deployed", `${next.color} live`);
  } catch (error) {
    return result(!dryRun && (await rollback()) ? "rolled-back" : "failed", String(error));
  } finally {
    cancel();
  }
}
