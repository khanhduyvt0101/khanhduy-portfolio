#!/usr/bin/env bun
/**
 * The service installer: one implementation of docs/standards/service-installers.md for the kit's self-hosted services.
 * A service ships a spec (`services/<name>/deploy/service.json`) and a two-line `install.sh` that calls this file:
 *
 *   install.sh install              install or update; idempotent, restarts only when something it owns changed
 *   install.sh --check              drift + health, changes nothing: exit 0 healthy, 1 drift or unhealthy, 3 not installed
 *   install.sh uninstall [--purge]  stop and remove what install wrote; data, secrets and the user go only with --purge
 *   install.sh backup               the spec's `backup` block -> vault-push (dump into its services dir, push to the vault)
 *   install.sh restore-drill        restore the newest vault snapshot into a scratch dir, check it, print the time
 *
 * Site settings: `--config <file>` (or KIT_SERVICE_CONFIG, default `<spec>.site.json` next to the spec; all optional),
 * then the environment: KIT_SERVICE_PREFIX, KIT_SERVICE_PORT, KIT_SERVICE_HOST, KIT_SERVICE_ROOT (scratch prefix of
 * every path: nothing is owned, built or started for real). Linux with systemd, macOS with launchd
 * (service-launchd.ts: as root a LaunchDaemon, else a LaunchAgent of the caller); a `command` spec (a hosted Worker)
 * runs its deploy commands instead. Secrets are generated into the service's env file and never printed.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { launchdActivate, launchdRemove, launchdState, renderPlist } from "./service-launchd.ts";
import {
  appSource,
  bunPath,
  envStartHash,
  fill,
  type Layout,
  layout,
  loadSpec,
  type Options,
  parseEnvNames,
  renderSlice,
  renderUnit,
  SERVICE_EXIT,
  type ServiceSpec,
  type SiteConfig,
  type Sys,
  UsageError,
} from "./service-spec.ts";

export { type Options, SERVICE_EXIT, type ServiceSpec, type SiteConfig, type Sys } from "./service-spec.ts";

function writeIfChanged(o: Options, l: Layout, path: string, text: string, mode: number): boolean {
  const file = l.real(path);
  if (existsSync(file) && readFileSync(file, "utf8") === text) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.new`, text, { mode });
  chmodSync(`${file}.new`, mode);
  renameSync(`${file}.new`, file);
  o.sys.log(`installed ${path}`);
  return true;
}

const systemctl = () => process.env.SYSTEMCTL ?? "systemctl";
const must = (o: Options, argv: string[], opts?: Parameters<Sys["run"]>[1]) => {
  if (o.sys.run(argv, opts).code !== 0) throw new Error(`failed: ${argv.join(" ")}`);
};

async function healthy(o: Options, url: string, waitS: number): Promise<boolean> {
  for (let i = 0; ; i++) {
    if (await o.sys.fetchOk(url)) return true;
    if (i >= waitS) return false;
    await o.sys.sleep(1000);
  }
}

async function installService(o: Options, spec: ServiceSpec): Promise<number> {
  const l = layout(o, spec);
  const { sys } = o;
  const launchd = l.init === "launchd";
  if (!l.scratch && sys.platform !== "linux" && !launchd)
    throw new UsageError("services install on Linux (systemd) or macOS (launchd)");
  if (!l.scratch && !l.userScope && sys.uid !== 0)
    throw new UsageError("run as root (or set KIT_SERVICE_ROOT for a scratch render)");
  const active =
    !l.scratch && (launchd ? launchdState(o, l).running : sys.run([systemctl(), "is-active", "-q", l.unit]).code === 0);
  if (!l.scratch && !active && (await sys.portBusy(l.host, l.port)))
    throw new UsageError(`${l.host}:${l.port} is already in use: set "port" in the site config (KIT_SERVICE_PORT)`);
  const own = (path: string, who: "svc" | "cfg" | "root", recursive = false) => {
    if (!l.scratch && l.owners) must(o, ["chown", ...(recursive ? ["-R"] : []), l.owners[who], l.real(path)]);
  };
  const dir = (path: string, mode: number, who: "svc" | "cfg" | "root") => {
    mkdirSync(l.real(path), { recursive: true });
    chmodSync(l.real(path), mode);
    own(path, who);
  };

  // 1. user and directories (macOS: the user must exist; without root it is the caller)
  if (!l.scratch && !l.userScope && sys.run(["id", "-u", l.user], { quiet: true }).code !== 0) {
    if (launchd)
      throw new UsageError(
        `no user ${l.user}: create it with the system's user tools, or set "user" in the site config`,
      );
    must(o, ["useradd", "--system", "--user-group", "--home-dir", l.data, "--shell", "/usr/sbin/nologin", l.user]);
    sys.log(`created user ${l.user}`);
  }
  dir(l.data, 0o750, "svc");
  dir(l.etc, 0o750, "cfg");
  dir(l.opt, 0o755, "root");
  if (l.logDir) dir(l.logDir, 0o750, "svc");
  let restart = false;

  // 2. the Bun binary and the app copy (rebuilt only when the source or its build steps changed)
  const bun = bunPath(o, l);
  if (bun.copyFrom && statSync(l.real(bun.path), { throwIfNoEntry: false })?.size !== statSync(bun.copyFrom).size) {
    mkdirSync(dirname(l.real(bun.path)), { recursive: true });
    copyFileSync(bun.copyFrom, `${l.real(bun.path)}.new`);
    chmodSync(`${l.real(bun.path)}.new`, 0o755);
    renameSync(`${l.real(bun.path)}.new`, l.real(bun.path));
    sys.log(`installed ${bun.path}`);
    restart = true;
  }
  const source = appSource(spec, l);
  const marker = join(l.real(l.app), ".kit-app.json");
  // the Kit commit of this copy (null for a vendored kit; a scratch render calls no tool): --check compares against
  // it, not against wherever the checkout is later
  const commit = l.scratch ? null : kitCommit(o, l.kitRoot);
  const appMarker = `${JSON.stringify(commit ? { hash: source.hash, commit } : { hash: source.hash })}\n`;
  const had = existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")) : {};
  if (had.hash === source.hash && (had.commit ?? null) !== commit) writeFileSync(marker, appMarker); // same code
  if ((had.hash ?? "") !== source.hash) {
    const staged = `${l.opt}/app.new`;
    rmSync(l.real(staged), { recursive: true, force: true });
    for (const [rel, abs] of source.files) {
      mkdirSync(dirname(join(l.real(staged), rel)), { recursive: true });
      copyFileSync(abs, join(l.real(staged), rel));
      chmodSync(join(l.real(staged), rel), statSync(abs).mode & 0o777);
    }
    if (spec.build?.length && !l.scratch) {
      const home = `${l.opt}/.build-home`;
      dir(home, 0o700, "svc");
      own(staged, "svc", true);
      const env = { HOME: home, PATH: `${dirname(bun.path)}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}` };
      for (const step of spec.build)
        must(
          o,
          step.run.map((arg) => fill(arg, { bun: bun.path })),
          {
            cwd: join(l.real(staged), step.cwd ?? "."),
            user: l.owners ? l.user : undefined,
            env: { ...env, ...step.env },
          },
        );
      rmSync(l.real(home), { recursive: true, force: true });
    }
    writeFileSync(join(l.real(staged), ".kit-app.json"), appMarker);
    own(staged, "root", true); // the service reads its code, it cannot rewrite it
    if (!l.scratch && l.owners) must(o, ["chmod", "-R", "u=rwX,go=rX", l.real(staged)]);
    rmSync(l.real(`${l.opt}/app.prev`), { recursive: true, force: true });
    if (existsSync(l.real(l.app))) renameSync(l.real(l.app), l.real(`${l.opt}/app.prev`));
    renameSync(l.real(staged), l.real(l.app));
    sys.log(`installed ${l.app} (${source.files.length} files)`);
    restart = true;
  }

  // 3. env file: site settings and secrets (KEY=value). Missing secrets are generated; values are never shown.
  const envReal = l.real(l.envFile);
  let envText = existsSync(envReal)
    ? readFileSync(envReal, "utf8")
    : `# ${l.base}: site settings and secrets, KEY=value per line (services/${spec.name}/.env.example lists the names).\n# Run the installer again after an edit: it restarts the service when this file changed.\n`;
  const have = parseEnvNames(envText);
  for (const name of spec.secrets ?? []) {
    if (have.has(name)) continue;
    envText += `${envText.endsWith("\n") ? "" : "\n"}${name}=${sys.secret()}\n`;
    sys.log(`generated ${name} in ${l.envFile} (value not shown)`);
  }
  if (!existsSync(envReal) || readFileSync(envReal, "utf8") !== envText) {
    writeFileSync(`${envReal}.new`, envText, { mode: 0o640 });
    renameSync(`${envReal}.new`, envReal);
  }
  chmodSync(envReal, 0o640);
  own(l.envFile, "cfg");
  for (const file of spec.files ?? []) {
    const to = fill(file.to, { etc: l.etc, data: l.data });
    if (existsSync(l.real(to))) continue;
    const text = fill(readFileSync(join(l.kitRoot, file.from), "utf8"), { port: l.port, host: l.host, data: l.data });
    writeFileSync(
      l.real(to),
      text.replace(/CHANGE_ME_[A-Z0-9_]+/g, () => sys.secret()),
      { mode: 0o640 },
    );
    own(to, "cfg");
    sys.log(`installed ${to} (secrets generated, not shown; yours to edit from now on)`);
    restart = true;
  }
  const started = join(l.real(l.opt), ".env-started");
  const { hash: envHash, legacy } = envStartHash(envText, spec.envNoRestart);
  const startedHash = existsSync(started) ? readFileSync(started, "utf8") : "";
  // a change of an `envNoRestart` key only (a release label) waits for the next real restart
  if (startedHash !== envHash && startedHash !== legacy) restart = true;

  // 4. units (systemd) or the job file (launchd)
  let reload = false;
  if (l.sliceFile && writeIfChanged(o, l, l.sliceFile, renderSlice(spec, l), 0o644)) reload = true;
  const text = launchd ? renderPlist(spec, l, bun.path, o.config.env) : renderUnit(spec, l, bun.path, o.config.env);
  if (writeIfChanged(o, l, l.unitFile, text, 0o644)) reload = restart = true;
  if (l.scratch) {
    sys.log(`${spec.name}: rendered under ${o.root} (nothing started)`);
    return SERVICE_EXIT.ok;
  }
  if (launchd) await launchdActivate(o, l, { file: reload, restart });
  else {
    if (reload) must(o, [systemctl(), "daemon-reload"]);
    must(o, [systemctl(), "enable", "-q", l.unit]);
    if (active && restart) {
      must(o, [systemctl(), "restart", l.unit]);
      sys.log(`restarted ${l.unit}`);
    } else if (!active) must(o, [systemctl(), "start", l.unit]);
  }
  writeFileSync(started, envHash);
  if (!(await healthy(o, l.url, o.config.healthWaitS ?? 30))) {
    const where = launchd ? `its logs: ${l.logDir}` : `the unit's journal: ${l.unit}`;
    sys.log(`${spec.name}: NOT healthy at ${l.url} (read ${where})`);
    return SERVICE_EXIT.drift;
  }
  sys.log(`${spec.name}: installed, healthy (${l.url})`);
  return SERVICE_EXIT.ok;
}

/**
 * The Kit commit a checkout is at: the sha of a `kit-release` revision (KIT_RELEASE.json), else HEAD when the kit
 * root is the top of its own git work tree. A kit vendored inside another repo has no commit of its own: null.
 */
export function kitCommit(o: Options, kitRoot: string): string | null {
  const marker = join(kitRoot, "KIT_RELEASE.json");
  if (existsSync(marker)) {
    const sha = JSON.parse(readFileSync(marker, "utf8")).sha;
    return typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  }
  const r = o.sys.run(["git", "-C", kitRoot, "rev-parse", "--show-toplevel", "HEAD"], { capture: true, quiet: true });
  const [top, head] = (r.out ?? "").trim().split("\n");
  if (r.code !== 0 || !top || !head || !/^[0-9a-f]{40}$/.test(head)) return null;
  return realpathSync(top) === realpathSync(kitRoot) ? head : null;
}

/**
 * The tree of an installed Kit commit, to check against when the checkout has moved on: the host's `kit-release`
 * revision (`KIT_RELEASE_ROOT`, default /opt/kit/releases), else `git archive` of that commit from the checkout into a
 * temp dir (`cleanup` removes it). Null when neither has it (a commit the checkout never fetched).
 */
function pinnedTree(o: Options, kitRoot: string, commit: string): { root: string; cleanup: () => void } | null {
  const release = join(process.env.KIT_RELEASE_ROOT || "/opt/kit/releases", commit);
  if (existsSync(join(release, "KIT_RELEASE.json")) && kitCommit(o, release) === commit)
    return { root: release, cleanup: () => {} };
  const dir = mkdtempSync(join(tmpdir(), "kit-service-pin-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  const tar = join(dir, "tree.tar");
  const ok =
    o.sys.run(["git", "-C", kitRoot, "archive", "-o", tar, commit], { quiet: true }).code === 0 &&
    existsSync(tar) &&
    o.sys.run(["tar", "-xf", tar, "-C", dir], { quiet: true }).code === 0;
  if (!ok) {
    cleanup();
    return null;
  }
  rmSync(tar, { force: true });
  return { root: dir, cleanup };
}

async function checkService(o: Options, spec: ServiceSpec): Promise<number> {
  // Check against what is INSTALLED, not against wherever the checkout is now: a checkout that follows main would
  // call every unrelated Kit merge drift. The app marker names the Kit commit it was installed from; when the
  // checkout is at another commit, the check runs against that commit's tree (same site config) and only says the
  // checkout is ahead. An edited copy or an edited unit still differs from its own commit's tree: that is drift.
  const l0 = layout(o, spec);
  const markerFile = l0.real(`${l0.app}/.kit-app.json`);
  const installed = existsSync(markerFile) ? (JSON.parse(readFileSync(markerFile, "utf8")).commit ?? null) : null;
  const head = installed ? kitCommit(o, l0.kitRoot) : null;
  if (typeof installed === "string" && head && installed !== head) {
    const tree = pinnedTree(o, l0.kitRoot, installed);
    if (!tree) {
      o.sys.log(`differs: ${l0.app} (installed from Kit ${installed.slice(0, 12)}, a commit this checkout lacks)`);
      return SERVICE_EXIT.drift;
    }
    try {
      const specFile = join(tree.root, relative(l0.kitRoot, o.specFile));
      if (!existsSync(specFile)) {
        o.sys.log(`differs: ${l0.app} (Kit ${installed.slice(0, 12)} has no ${relative(l0.kitRoot, o.specFile)})`);
        return SERVICE_EXIT.drift;
      }
      o.sys.log(
        `${spec.name}: installed Kit ${installed.slice(0, 12)}, checkout at ${head.slice(0, 12)}: checked against the installed one`,
      );
      return await checkInstalled({ ...o, specFile }, loadSpec(specFile));
    } finally {
      tree.cleanup();
    }
  }
  return await checkInstalled(o, spec);
}

async function checkInstalled(o: Options, spec: ServiceSpec): Promise<number> {
  const l = layout(o, spec);
  const { sys } = o;
  const launchd = l.init === "launchd";
  const read = (path: string) => (existsSync(l.real(path)) ? readFileSync(l.real(path), "utf8") : null);
  if (read(l.unitFile) === null) {
    sys.log(`${spec.name}: not installed (${l.unitFile} is absent)`);
    return SERVICE_EXIT.notInstalled;
  }
  const drift: string[] = [];
  const bun = bunPath(o, l);
  const want = launchd ? renderPlist(spec, l, bun.path, o.config.env) : renderUnit(spec, l, bun.path, o.config.env);
  if (read(l.unitFile) !== want) drift.push(`differs: ${l.unitFile}`);
  if (l.sliceFile && read(l.sliceFile) !== renderSlice(spec, l)) drift.push(`differs: ${l.sliceFile}`);
  if (bun.copyFrom && !existsSync(l.real(bun.path))) drift.push(`missing: ${bun.path}`);
  const marker = read(`${l.app}/.kit-app.json`);
  if (!marker) drift.push(`missing: ${l.app}`);
  else if (JSON.parse(marker).hash !== appSource(spec, l).hash) drift.push(`differs: ${l.app} (source changed)`);
  const env = read(l.envFile);
  if (env === null) drift.push(`missing: ${l.envFile}`);
  else {
    if ((statSync(l.real(l.envFile)).mode & 0o007) !== 0) drift.push(`mode: ${l.envFile} is readable by everyone`);
    const have = parseEnvNames(env);
    for (const name of spec.secrets ?? []) if (!have.has(name)) drift.push(`unset: ${name} in ${l.envFile}`);
    for (const file of spec.files ?? []) {
      const to = fill(file.to, { etc: l.etc, data: l.data });
      if (read(to) === null) drift.push(`missing: ${to}`);
    }
    const startHash = envStartHash(env, spec.envNoRestart);
    const startedHash = read(`${l.opt}/.env-started`);
    if (!l.scratch && startedHash !== startHash.hash && startedHash !== startHash.legacy)
      drift.push(`changed since the last start: ${l.envFile} (run install)`);
  }
  if (!l.scratch) {
    if (!l.userScope && sys.run(["id", "-u", l.user], { quiet: true }).code !== 0)
      drift.push(`missing: user ${l.user}`);
    const state = launchd
      ? launchdState(o, l)
      : {
          loaded: sys.run([systemctl(), "is-enabled", "-q", l.unit]).code === 0,
          running: sys.run([systemctl(), "is-active", "-q", l.unit]).code === 0,
        };
    if (!state.loaded) drift.push(`${launchd ? "not loaded" : "not enabled"}: ${launchd ? l.target : l.unit}`);
    if (!state.running) drift.push(`not ${launchd ? "running" : "active"}: ${launchd ? l.target : l.unit}`);
    else if (!(await sys.fetchOk(l.url))) drift.push(`unhealthy: ${l.url}`);
  }
  for (const line of drift) sys.log(line);
  if (drift.length === 0) sys.log(`${spec.name}: no drift${l.scratch ? "" : `, healthy (${l.url})`}`);
  return drift.length ? SERVICE_EXIT.drift : SERVICE_EXIT.ok;
}

function uninstallService(o: Options, spec: ServiceSpec, purge: boolean): number {
  const l = layout(o, spec);
  const { sys } = o;
  const launchd = l.init === "launchd";
  if (!l.scratch && !l.userScope && sys.uid !== 0) throw new UsageError("run as root");
  if (!l.scratch && launchd) launchdRemove(o, l);
  else if (!l.scratch) {
    sys.run([systemctl(), "disable", "--now", "-q", l.unit], { quiet: true });
    sys.run([systemctl(), "reset-failed", l.unit], { quiet: true });
  }
  const gone: string[] = [];
  const paths = [l.unitFile, l.sliceFile, l.opt, ...(purge ? [l.etc, l.data, l.logDir, l.ownDir] : [])];
  for (const path of paths) {
    if (!path || !existsSync(l.real(path))) continue;
    rmSync(l.real(path), { recursive: true, force: true });
    gone.push(path);
  }
  if (!l.scratch && !launchd) {
    sys.run([systemctl(), "daemon-reload"]);
    if (l.sliceFile) {
      sys.run([systemctl(), "stop", l.slice], { quiet: true });
      // `<prefix>-<name>.slice` lives in an implicit parent `<prefix>.slice`: stop it once nothing runs in it
      const parent = `${l.slice.slice(0, l.slice.lastIndexOf("-"))}.slice`;
      const tasks = sys.run([systemctl(), "show", parent, "-p", "TasksCurrent", "--value"], { capture: true });
      if (tasks.out?.trim() === "0") sys.run([systemctl(), "stop", parent], { quiet: true });
    }
    if (purge && sys.run(["id", "-u", l.user], { quiet: true }).code === 0) {
      must(o, ["userdel", l.user]);
      gone.push(`user ${l.user}`);
    }
  }
  for (const path of gone) sys.log(`removed ${path}`);
  const kept = purge ? [] : [l.etc, l.data, l.logDir ?? ""].filter((p) => p && existsSync(l.real(p)));
  const user = launchd ? "" : ` and user ${l.user}`; // macOS: the installer never creates the user
  sys.log(`${spec.name}: uninstalled${kept.length ? `; kept ${kept.join(", ")}${user} (--purge removes them)` : ""}`);
  return SERVICE_EXIT.ok;
}

/** A hosted service (a Worker): the verbs run the spec's own deploy commands with the site `vars`. */
async function command(o: Options, spec: ServiceSpec, verb: "install" | "check" | "uninstall"): Promise<number> {
  const vars: Record<string, string> = { ...o.config.vars };
  const missing = (spec.requires ?? []).filter((k) => !vars[k]);
  if (missing.length) {
    o.sys.log(`${spec.name}: not installed (site config "vars" lacks ${missing.join(", ")})`);
    return verb === "check" ? SERVICE_EXIT.notInstalled : SERVICE_EXIT.usage;
  }
  const serviceDir = resolve(dirname(o.specFile), "..");
  const url = fill(spec.health, vars);
  if (verb === "uninstall" && !spec.uninstall?.length) {
    o.sys.log(
      `${spec.name}: not removed by this installer. ${spec.uninstallNote ?? "Remove it with its hosting tool."}`,
    );
    return SERVICE_EXIT.drift;
  }
  if (verb !== "check") {
    // the release id a deploy step may name: the site's, else the commit of the checkout being deployed
    const head = o.sys.run(["git", "rev-parse", "HEAD"], { cwd: serviceDir, capture: true, quiet: true });
    vars.release ??= head.out?.trim() ?? "";
    for (const step of (verb === "install" ? spec.install : spec.uninstall) ?? []) {
      const argv = step.run.map((a) => fill(a, { ...vars, bun: o.sys.bun }));
      if (o.sys.run(argv, { cwd: join(serviceDir, step.cwd ?? "."), env: step.env }).code !== 0) {
        o.sys.log(`${spec.name}: ${verb} stopped at: ${step.run.join(" ")}`);
        return SERVICE_EXIT.drift;
      }
    }
    if (verb === "uninstall") {
      o.sys.log(`${spec.name}: uninstalled (its stores are not deleted)`);
      return SERVICE_EXIT.ok;
    }
  }
  const ok = await healthy(o, url, verb === "install" ? (o.config.healthWaitS ?? 30) : 0);
  o.sys.log(ok ? `${spec.name}: healthy (${url})` : `unhealthy: ${url}`);
  return ok ? SERVICE_EXIT.ok : SERVICE_EXIT.drift;
}

export type Verb = "install" | "check" | "uninstall" | "backup" | "restore-drill";

/**
 * `backup`: the spec's `backup` block (or the site's `vault`) goes to the host's vault-push tool, which dumps it into
 * its services dir (default /var/backups/vault/<name>/) and pushes it to the vault; from then on its hourly run does.
 * `restore-drill`: vault-push restores the newest snapshot into a scratch dir, checks it and prints the time.
 */
export function vaultVerb(o: Options, spec: ServiceSpec, verb: "backup" | "restore-drill"): number {
  const tool = process.env.VAULT_PUSH || "vault-push";
  let argv = [tool, "restore-drill", spec.name];
  if (verb === "backup") {
    if (!spec.backup && !o.config.vault) {
      o.sys.log(`${spec.name}: no backup block in ${o.specFile} and no site "vault"`);
      return SERVICE_EXIT.usage;
    }
    const vars: Record<string, string> = { ...o.config.vars, bun: o.sys.bun };
    if (spec.kind === "systemd") {
      const l = layout(o, spec);
      Object.assign(vars, { data: l.data, etc: l.etc, app: l.app, base: l.base });
    }
    argv = [tool, "backup", spec.name, "--spec", o.specFile];
    if (o.configFile) argv.push("--site", o.configFile);
    for (const [k, v] of Object.entries(vars)) argv.push("--set", `${k}=${v}`);
  }
  // vault-push prints its own result and errors (never a dump's output or an env value): pass them through
  const r = o.sys.run(argv, {});
  if (r.code === 127) {
    o.sys.log(`${spec.name}: ${verb} needs the vault-push host tool (host-tools module) on PATH or in VAULT_PUSH`);
    return SERVICE_EXIT.usage;
  }
  return r.code === 0 ? SERVICE_EXIT.ok : r.code === 2 ? SERVICE_EXIT.usage : SERVICE_EXIT.drift;
}

export async function serviceInstaller(verb: Verb, o: Options, flags: { purge?: boolean } = {}): Promise<number> {
  try {
    const spec = loadSpec(o.specFile);
    if (verb === "backup" || verb === "restore-drill") return vaultVerb(o, spec, verb);
    if (spec.kind === "command") return await command(o, spec, verb);
    if (verb === "check") return await checkService(o, spec);
    return verb === "install" ? await installService(o, spec) : uninstallService(o, spec, flags.purge === true);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    o.sys.log(error.message);
    return SERVICE_EXIT.usage;
  }
}

const USAGE =
  "usage: install.sh install | --check | uninstall [--purge] | backup | restore-drill [--config <site.json>]";

/** argv of the wrapper -> what to do; `env` carries the KIT_SERVICE_* overrides. */
export function parseCli(argv: string[], env: Record<string, string | undefined>) {
  let verb: Verb | null = null;
  let specFile = "";
  let configFile = env.KIT_SERVICE_CONFIG ?? "";
  let purge = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--spec") specFile = argv[++i] ?? "";
    else if (a === "--config") configFile = argv[++i] ?? "";
    else if (a === "install") verb = "install";
    else if (a === "--check" || a === "check") verb = "check";
    else if (a === "uninstall" || a === "--uninstall") verb = "uninstall";
    else if (a === "backup" || a === "restore-drill") verb = a;
    else if (a === "--purge") purge = true;
    else throw new UsageError(USAGE);
  }
  // a mutating verb is always named: no verb (even with --config) prints the usage and changes nothing (cli.md 14)
  if (!specFile || verb === null) throw new UsageError(USAGE);
  specFile = resolve(specFile);
  const explicit = configFile !== "";
  if (!explicit) configFile = specFile.replace(/\.json$/, ".site.json");
  if (explicit && !existsSync(configFile)) throw new UsageError(`no site config at ${configFile}`);
  const config: SiteConfig = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : {};
  if (env.KIT_SERVICE_PREFIX) config.prefix = env.KIT_SERVICE_PREFIX;
  if (env.KIT_SERVICE_PORT) config.port = Number(env.KIT_SERVICE_PORT);
  if (env.KIT_SERVICE_HOST) config.host = env.KIT_SERVICE_HOST;
  const root = env.KIT_SERVICE_ROOT || undefined;
  return {
    verb,
    purge,
    specFile,
    config,
    configFile: existsSync(configFile) ? configFile : undefined,
    root,
    render: root !== undefined,
  };
}

function realSys(): Sys {
  return {
    run(argv, opts = {}) {
      const asUser =
        opts.user && process.getuid?.() === 0
          ? process.platform === "darwin"
            ? ["sudo", "-u", opts.user, "--"]
            : ["runuser", "-u", opts.user, "--"]
          : [];
      // user and init tools live in the sbin directories, which a non-login shell may not have on PATH
      const path = `${opts.env?.PATH ?? process.env.PATH ?? ""}:/usr/local/sbin:/usr/sbin:/sbin`;
      try {
        const r = Bun.spawnSync([...asUser, ...argv], {
          cwd: opts.cwd,
          env: { ...process.env, ...opts.env, PATH: path },
          // a tool may echo what it was given: nothing a child prints reaches the log
          stdout: opts.capture ? "pipe" : "ignore",
          stderr: opts.quiet || opts.capture ? "ignore" : "inherit",
        });
        return { code: r.exitCode, out: opts.capture ? r.stdout?.toString() : undefined };
      } catch {
        return { code: 127 }; // the tool is not installed
      }
    },
    async fetchOk(url) {
      try {
        return (await fetch(url, { signal: AbortSignal.timeout(5000) })).ok;
      } catch {
        return false;
      }
    },
    portBusy: (host, port) =>
      new Promise((done) => {
        const socket = connect({ host, port, timeout: 1000 });
        socket.once("connect", () => done(true)).once("error", () => done(false));
        socket.once("timeout", () => done(false)).once("close", () => socket.destroy());
      }),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    secret: () => randomBytes(32).toString("hex"),
    log: (line) => console.log(line),
    uid: process.getuid?.() ?? -1,
    platform: process.platform,
    bun: process.execPath,
    home: homedir(),
    user: userInfo().username,
  };
}

/** Service wrappers can add a read-only diagnostic after a successful install or check, never during render. */
export async function installerMain(
  argv: string[],
  diagnose?: (o: Options, l: Layout, bun: string) => void,
): Promise<number> {
  try {
    const cli = parseCli(argv, process.env);
    const sys = realSys();
    const options = { ...cli, sys };
    const code = await serviceInstaller(cli.verb, options, { purge: cli.purge });
    if (diagnose && code === SERVICE_EXIT.ok && !cli.render && (cli.verb === "install" || cli.verb === "check")) {
      const current = layout(options, loadSpec(cli.specFile));
      diagnose(options, current, bunPath(options, current).path);
    }
    return code;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return error instanceof UsageError ? SERVICE_EXIT.usage : 1;
  }
}

if (import.meta.main) process.exit(await installerMain(process.argv.slice(2)));
