/**
 * Service installer, part 1: the spec a service ships, the site config, and what the installer derives from them (names,
 * paths, unit and slice text). The verbs are in service-install.ts; the rules in docs/standards/service-installers.md.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { sha, walk } from "./fsx.ts";
import { kitPath } from "./lanes.ts";
import { type Hardening, HardeningError, hardeningLines, validateHardening } from "./service-hardening.ts";

export const SERVICE_EXIT = { ok: 0, drift: 1, usage: 2, notInstalled: 3 } as const;

export interface Step {
  cwd?: string;
  run: string[];
  env?: Record<string, string>;
}

export interface ServiceSpec {
  name: string;
  kind: "systemd" | "command";
  /** systemd: directories copied from the kit layout root (the directory holding `services/` and `core/`), flat paths. */
  copy?: string[];
  /** Paths (relative to the layout root) never copied: local data, env files. */
  exclude?: string[];
  /** systemd: run once per new app copy, as the service user, `cwd` relative to the app. */
  build?: Step[];
  /** systemd: argv of the process (`{bun}` = the Bun binary) and its directory relative to the app. */
  exec?: string[];
  cwd?: string;
  port?: number;
  /** Non-secret settings written into the unit; values may use {port} {host} {data} {app} {etc} {base}. */
  env?: Record<string, string>;
  /**
   * systemd: config files the process reads, seeded once from a template in the kit layout and never overwritten
   * (the site edits them): {port} {host} {data} filled, every `CHANGE_ME_<NAME>` replaced by a generated secret.
   */
  files?: { from: string; to: string }[];
  /** Names generated once (random) into the env file. */
  secrets?: string[];
  /**
   * systemd: env-file keys whose change alone never restarts the service (labels read once at start, e.g. the release
   * id an installer writes on every Kit pin move): the new value is used from the next real restart (new code, unit or
   * any other env line). Without this, every pin move restarted the service for code that had not changed.
   */
  envNoRestart?: string[];
  /** systemd: path on the service's port; command: a URL with {vars}. */
  health: string;
  memoryMax?: string;
  /** Extra `[Service]` lines; `sandbox: false` drops the hardening profile (a build agent writes anywhere). */
  serviceLines?: string[];
  sandbox?: boolean;
  /**
   * systemd: the hardening profile (service-hardening.ts; strict by default, `readWritePaths` defaults to `{data}`).
   * Relaxations (root, capabilities, writable system) need `exception: { reason, until }`.
   */
  hardening?: Hardening;
  /** command: site `vars` that must be set, and the steps of each verb (`cwd` relative to the service directory). */
  requires?: string[];
  install?: Step[];
  uninstall?: Step[];
  /** command: what a person must remove by hand when `uninstall` has no steps (stores that hold user data). */
  uninstallNote?: string;
  /**
   * What the `backup` verb hands to the host's vault-push tool (host/host-tools/vault-push): `sqlite` globs (online
   * copies), `dump` commands ({argv, file}), `files` read directly, `exclude`, `every_h`, `critical`; {data} {etc}
   * {app} {base} {bun} and the site `vars` are filled in. The site config's `vault` replaces it.
   */
  backup?: Record<string, unknown>;
}

export interface SiteConfig {
  prefix?: string;
  user?: string;
  port?: number;
  host?: string;
  dataDir?: string;
  memoryMax?: string;
  /** An existing slice to run in (then no slice is written and the bound goes on the unit). */
  slice?: string;
  /** A Bun binary the service user can execute (default: this one, copied next to the app when it cannot). */
  bun?: string;
  env?: Record<string, string>;
  vars?: Record<string, string>;
  healthWaitS?: number;
  /** Replaces the spec's `backup` block for this site (same keys). */
  vault?: Record<string, unknown>;
}

export interface Sys {
  run(
    argv: string[],
    opts?: { cwd?: string; user?: string; env?: Record<string, string>; quiet?: boolean; capture?: boolean },
  ): { code: number; out?: string };
  fetchOk(url: string): Promise<boolean>;
  portBusy(host: string, port: number): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  secret(): string;
  log(line: string): void;
  uid: number;
  platform: string;
  /** The Bun binary running this installer. */
  bun: string;
  /** macOS without root: the caller's home and name (the service runs as them, under their home). */
  home?: string;
  user?: string;
}

export interface Options {
  specFile: string;
  config: SiteConfig;
  /** The site config file (read by vault-push for its `vault` block). */
  configFile?: string;
  /** Prefix of every path the installer writes (tests, review). */
  root?: string;
  /** Write the files only: no user, ownership, build or systemd call (what KIT_SERVICE_ROOT asks for). */
  render?: boolean;
  sys: Sys;
}

export class UsageError extends Error {}

const NAME = /^[a-z][a-z0-9-]{0,40}$/;

export function loadSpec(file: string): ServiceSpec {
  const spec = JSON.parse(readFileSync(file, "utf8")) as ServiceSpec;
  if (!NAME.test(spec.name ?? "")) throw new UsageError(`${file}: "name" must be lowercase [a-z0-9-]`);
  if (spec.kind !== "systemd" && spec.kind !== "command") throw new UsageError(`${file}: "kind" is systemd or command`);
  if (typeof spec.health !== "string") throw new UsageError(`${file}: "health" is required`);
  if (spec.kind === "systemd" && (!spec.exec?.length || !spec.copy?.length || !spec.port))
    throw new UsageError(`${file}: a systemd service needs "copy", "exec" and "port"`);
  if (spec.hardening !== undefined)
    try {
      validateHardening(spec.hardening, file);
      if (spec.hardening.user || spec.hardening.dynamicUser)
        throw new HardeningError(`${file}: the installer owns the user`);
    } catch (error) {
      throw error instanceof HardeningError ? new UsageError(error.message) : error;
    }
  return spec;
}

/**
 * Everything the installer owns for one service, derived from spec + site config. Linux: systemd, run as root. macOS:
 * launchd; as root a LaunchDaemon under the same paths, run as an existing user; without root a LaunchAgent of the
 * caller with every path under their home (it runs while they are signed in: turn on automatic sign-in).
 */
export function layout(o: Options, spec: ServiceSpec) {
  const c = o.config;
  const prefix = c.prefix ?? "kit-";
  if (!/^[a-z][a-z0-9-]*-$/.test(prefix)) throw new UsageError(`prefix "${prefix}": lowercase, ending in "-"`);
  const base = `${prefix}${spec.name}`;
  const init: "systemd" | "launchd" = o.sys.platform === "darwin" ? "launchd" : "systemd";
  const userScope = init === "launchd" && o.sys.uid !== 0;
  const home = o.sys.home ?? homedir();
  const self = o.sys.user ?? userInfo().username;
  if (userScope && c.user && c.user !== self)
    throw new UsageError(
      `user "${c.user}": without root the service runs as you (${self}); run as root for another user`,
    );
  const user = userScope ? self : (c.user ?? base);
  if (!userScope && !NAME.test(user)) throw new UsageError(`user "${user}": lowercase [a-z0-9-]`);
  const port = Number(c.port ?? spec.port ?? 0);
  if (spec.kind === "systemd" && !(Number.isInteger(port) && port > 0 && port < 65536))
    throw new UsageError(`port "${c.port}": 1-65535`);
  const host = c.host ?? "127.0.0.1";
  const own = join(home, "Library", "Application Support", base);
  const data = c.dataDir ?? (userScope ? `${own}/data` : `/var/lib/${base}`);
  const opt = userScope ? `${own}/opt` : `/opt/${base}`;
  const etc = userScope ? `${own}/etc` : `/etc/${base}`;
  const slice = c.slice ?? `${base}.slice`;
  const label = `dev.kit.${base}`;
  const kitRoot = resolve(dirname(o.specFile), "..", "..", "..");
  const real = (p: string) => (o.root ? join(o.root, p) : p);
  const linux = init === "systemd";
  return {
    base,
    user,
    port,
    host,
    data,
    opt,
    etc,
    kitRoot,
    real,
    scratch: o.render === true,
    init,
    userScope,
    /** Owner of the service's own files (data), of what it reads (etc, env) and of the code; null: no chown. */
    owners: userScope
      ? null
      : linux
        ? { svc: `${user}:${user}`, cfg: `root:${user}`, root: "root:root" }
        : { svc: user, cfg: user, root: "root:wheel" },
    app: `${opt}/app`,
    envFile: `${etc}/env`,
    unit: linux ? `${base}.service` : label,
    unitFile: linux
      ? `/etc/systemd/system/${base}.service`
      : userScope
        ? join(home, "Library", "LaunchAgents", `${label}.plist`)
        : `/Library/LaunchDaemons/${label}.plist`,
    /** launchd: the job's domain/label, its log folder and the folder holding everything (user scope). */
    target: `${userScope ? `gui/${o.sys.uid}` : "system"}/${label}`,
    label,
    domain: userScope ? `gui/${o.sys.uid}` : "system",
    logDir: linux ? null : userScope ? join(home, "Library", "Logs", base) : `/var/log/${base}`,
    ownDir: userScope ? own : null,
    slice,
    sliceFile: !linux || c.slice ? null : `/etc/systemd/system/${slice}`,
    memoryMax: c.memoryMax ?? spec.memoryMax ?? "512M",
    url: `http://${host}:${port}${spec.health}`,
  };
}
export type Layout = ReturnType<typeof layout>;

export const fill = (text: string, vars: Record<string, string | number>) =>
  text.replace(/\{([a-z]+)\}/g, (all, key: string) => (key in vars ? String(vars[key]) : all));

function unitEnv(key: string, value: string): string {
  if (!/^[A-Z][A-Z0-9_]*$/.test(key) || /[\n\r]/.test(value)) throw new UsageError(`env ${key}: bad name or value`);
  return `Environment="${key}=${value.replace(/[\\"]/g, "\\$&").replace(/%/g, "%%")}"`;
}

const HEADER = "# Generated by the kit service installer (docs/standards/service-installers.md). Do not edit:";

export function renderUnit(spec: ServiceSpec, l: Layout, bun: string, extraEnv: Record<string, string> = {}): string {
  const vars = { port: l.port, host: l.host, data: l.data, app: l.app, etc: l.etc, base: l.base, bun };
  const env = { ...spec.env, ...extraEnv };
  return [
    `${HEADER} change services/${spec.name}/deploy or the site config and run install again.`,
    "[Unit]",
    `Description=${l.base} (kit service ${spec.name})`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    `User=${l.user}`,
    `Group=${l.user}`,
    `Slice=${l.slice}`,
    ...(l.sliceFile ? [] : [`MemoryMax=${l.memoryMax}`]),
    `WorkingDirectory=${join(l.app, spec.cwd ?? ".")}`,
    ...Object.entries(env).map(([k, v]) => unitEnv(k, fill(v, vars))),
    `EnvironmentFile=${l.envFile}`,
    `ExecStart=${(spec.exec ?? []).map((a) => fill(a, vars)).join(" ")}`,
    "Restart=on-failure",
    "RestartSec=3",
    ...(spec.sandbox === false
      ? ["NoNewPrivileges=yes", "PrivateTmp=yes"]
      : hardeningLines({ readWritePaths: ["{data}"], ...spec.hardening }, vars)),
    ...(spec.serviceLines ?? []),
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

export function renderSlice(spec: ServiceSpec, l: Layout): string {
  return [
    `${HEADER} the bound is "memoryMax" of the site config.`,
    "[Unit]",
    `Description=${l.base}: memory and task bounds of kit service ${spec.name}`,
    "",
    "[Slice]",
    `MemoryMax=${l.memoryMax}`,
    "TasksMax=1024",
    "",
  ].join("\n");
}

/** Files of the app copy as `[path relative to the layout root, absolute source]`, and one hash over all of them. */
export function appSource(spec: ServiceSpec, l: Layout): { files: [string, string][]; hash: string } {
  const skip = (rel: string) =>
    /(^|\/)(\.env|\.dev\.vars)$/.test(rel) || (spec.exclude ?? []).some((x) => rel === x || rel.startsWith(`${x}/`));
  const files: [string, string][] = [];
  for (const dir of spec.copy ?? []) {
    // `copy` names the flat layout (`core/<id>`) the app runs in; in a kit checkout a module may sit in another lane
    const from = kitPath(l.kitRoot, dir);
    if (!existsSync(join(l.kitRoot, from))) throw new UsageError(`${dir} is missing under ${l.kitRoot}`);
    for (const f of walk(join(l.kitRoot, from))) {
      const rel = `${dir}/${f}`;
      if (!skip(rel) && !rel.endsWith(".site.json")) files.push([rel, join(l.kitRoot, from, f)]);
    }
  }
  const lines = files.map(([rel, abs]) => `${rel} ${sha(readFileSync(abs))}`);
  return { files, hash: sha([...lines, JSON.stringify(spec.build ?? [])].join("\n")) };
}

/**
 * The hash of an env file that decides a restart: every line except the `envNoRestart` keys. `legacy` = the hash of the
 * whole text (the marker installers wrote before `envNoRestart`), so the first install after it restarts nothing.
 */
export function envStartHash(text: string, noRestart: string[] = []): { hash: string; legacy: string } {
  const skip = new Set(noRestart);
  const kept = text.split("\n").filter((line) => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line.trim());
    return !(m?.[1] && skip.has(m[1]));
  });
  return { hash: skip.size ? sha(`env-start\n${kept.join("\n")}`) : sha(text), legacy: sha(text) };
}

export function parseEnvNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const line of text.split("\n")) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line.trim());
    if (m?.[1]) names.add(m[1]);
  }
  return names;
}

/** The Bun binary the unit starts: a configured one, this one when the service user can reach it, else a copy. */
export function bunPath(o: Options, l: Layout): { path: string; copyFrom: string | null } {
  if (o.config.bun) return { path: o.config.bun, copyFrom: null };
  if (l.scratch) return { path: `${l.opt}/bin/bun`, copyFrom: null };
  let reachable = true; // a user-scope service runs as the caller: their Bun always is
  for (let dir = o.sys.bun; !l.userScope && reachable && dir !== dirname(dir); dir = dirname(dir))
    reachable = ((statSync(dir, { throwIfNoEntry: false })?.mode ?? 0) & 0o005) === 0o005;
  return reachable ? { path: o.sys.bun, copyFrom: null } : { path: `${l.opt}/bin/bun`, copyFrom: o.sys.bun };
}
