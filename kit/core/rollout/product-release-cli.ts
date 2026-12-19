#!/usr/bin/env bun
/**
 * Multi-target product release: one artifact -> N targets of different kinds, staging then production, per-target
 * last-deployed, Tier A hooks, host wiring. Engine and file format: src/product-release.ts (README "Product release").
 *
 *   bun kit/core/rollout/product-release-cli.ts run release.json             the `kit release` command (T2)
 *   bun kit/core/rollout/product-release-cli.ts run --until staging release.json   a branch on staging only (KIT_COMMIT
 *                                                                           defaults to HEAD; production never moves)
 *   bun kit/core/rollout/product-release-cli.ts backup release.json          release.backup (tier A)
 *   bun kit/core/rollout/product-release-cli.ts rollback release.json        release.rollback (tier A)
 *   bun kit/core/rollout/product-release-cli.ts rollback --check release.json  release.rollbackCheck (tier A)
 *   bun kit/core/rollout/product-release-cli.ts plan release.json            offline check (gate deploy:plan)
 *   bun kit/core/rollout/product-release-cli.ts status release.json          live id + last commit per env/target
 *   bun kit/core/rollout/product-release-cli.ts install [--check|--dry-run] release.json   host wiring (`host`)
 *
 * `run` needs KIT_COMMIT (and reads KIT_LAST_DEPLOYED, KIT_READY, KIT_RESULT, KIT_JOB from `kit release`).
 * Exit codes: run = the release contract (0, 1, 4, 5); install --check 0 clean / 1 drift; 2 usage or config.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { assertPin } from "../gates/src/pin.ts";
import { systemHost } from "./slots-cli.ts";
import {
  baseVars,
  type Deps,
  type EnvState,
  envVars,
  fillVars,
  parseReleaseConfig,
  type ReleaseConfig,
  release,
  rollback,
  rollbackCheck,
  selectTargets,
  type TargetSpec,
  targetEnvs,
} from "./src/product-release.ts";
import { parseSlotsConfig, slotStatus } from "./src/slots.ts";

const HERE = import.meta.dir;
const sh = (cmd: string, env?: Record<string, string>): { code: number; out: string } => {
  const r = spawnSync("bash", ["-c", cmd], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, ...env },
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim() };
};
const lastLine = (s: string) => s.split("\n").pop()?.trim() ?? "";
const q = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
const run = (cmd: string, label: string, env: Record<string, string> = {}, cwd?: string): Promise<number> =>
  new Promise((done) => {
    const p = spawn("bash", ["-c", cmd], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env }, cwd });
    const tag = (b: Buffer) => b.toString().replace(/^(?=.)/gm, `[${label}] `);
    p.stdout.on("data", (b: Buffer) => process.stdout.write(tag(b)));
    p.stderr.on("data", (b: Buffer) => process.stderr.write(tag(b)));
    p.on("close", (code) => done(code ?? 1));
  });

// ---- Cloudflare Pages ---------------------------------------------------------------------------------------------
function cloudflare(c: ReleaseConfig): { token: string; account: string } {
  let token = process.env.CLOUDFLARE_API_TOKEN ?? "";
  let account = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";
  if ((!token || !account) && c.cloudflareEnv && existsSync(c.cloudflareEnv)) {
    for (const line of readFileSync(c.cloudflareEnv, "utf8").split("\n")) {
      const m = /^\s*(?:export\s+)?([A-Z_]+)=["']?([^"'\n]*)["']?\s*$/.exec(line);
      if (m?.[1] === "CLOUDFLARE_API_TOKEN" && !token) token = m[2] as string;
      if (m?.[1] === "CLOUDFLARE_ACCOUNT_ID" && !account) account = m[2] as string;
    }
  }
  return { token, account };
}
async function cfApi(c: ReleaseConfig, path: string, method = "GET"): Promise<Record<string, unknown> | null> {
  const { token, account } = cloudflare(c);
  if (!token || !account) return null;
  try {
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/pages/projects/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await r.json()) as { success?: boolean; result?: Record<string, unknown> };
    return r.ok && body.success ? (body.result ?? {}) : null;
  } catch {
    return null;
  }
}
const pagesProject = (t: TargetSpec, env: string) => t.project?.[env] as string;
export const siteOut = (c: ReleaseConfig, t: TargetSpec, env: string, commit: string) =>
  join(c.state, "sites", commit, `${t.id}-${env}`);

/** Copy of a static site ready to publish: maps removed, map comments stripped; throws when one would still go out. */
export function publishCopy(src: string, dst: string, noindex: boolean): void {
  if (!existsSync(join(src, "index.html"))) throw new Error(`no static build in ${src}`);
  if (
    noindex &&
    !/^Disallow:\s*\/\s*$/m.test(
      existsSync(join(src, "robots.txt")) ? readFileSync(join(src, "robots.txt"), "utf8") : "",
    )
  )
    throw new Error(`${src} is not a noindex build (robots.txt does not block crawlers)`);
  cpSync(src, dst, { recursive: true });
}
export function stripMaps(dir: string): void {
  const walk = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)],
    );
  for (const f of walk(dir)) {
    if (f.endsWith(".map")) rmSync(f);
    else if (/\.(m?js|css)$/.test(f)) {
      const text = readFileSync(f, "utf8");
      const clean = text
        .replace(/^\/\/# sourceMappingURL=.*\.map\s*$/gm, "")
        .replace(/^\/\*# sourceMappingURL=.*\.map \*\/\s*$/gm, "")
        .replace(/\/\/[#@] sourceMappingURL=[A-Za-z0-9._-]+\.map/g, "");
      if (clean !== text) writeFileSync(f, clean);
    }
  }
  const left = walk(dir).filter(
    (f) => f.endsWith(".map") || (/\.m?js$/.test(f) && /sourceMappingURL=[^\s'"`]+\.map/.test(readFileSync(f, "utf8"))),
  );
  if (left.length) throw new Error(`source maps would be published: ${left.slice(0, 3).join(" ")}`);
}

// ---- slots ----------------------------------------------------------------------------------------------------------
const slotsCfg = (t: TargetSpec) => parseSlotsConfig(JSON.parse(readFileSync(t.slots as string, "utf8")));
function slotsLive(c: ReleaseConfig, t: TargetSpec, env: string, prefer?: string | null): string | null {
  const cfg = slotsCfg(t);
  if (!cfg.envs[env]) return null;
  const comp = cfg.components[t.component as string];
  if (comp?.driver === "systemd" && comp.link) {
    try {
      return basename(resolve(cfg.envs[env].root, readlinkSync(join(cfg.envs[env].root, comp.link))));
    } catch {
      return null;
    }
  }
  try {
    const running = slotStatus({ config: cfg, host: systemHost, env, component: t.component as string, release: "" })
      .map((s) => s.artifact)
      .filter((a) => a !== "stopped" && a !== "unknown");
    if (prefer && running.includes(prefer)) return prefer;
    return running[0] ?? null;
  } catch {
    return null;
  }
}
function watchEnv(file: string | undefined): Record<string, string> {
  if (!file || !existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*(?:export\s+)?(WATCH_URL|WATCH_TOKEN|WATCH_READ_TOKEN)=["']?([^"'\n]*)["']?\s*$/.exec(line);
    if (m) out[m[1] === "WATCH_TOKEN" ? "WATCH_READ_TOKEN" : (m[1] as string)] = m[2] as string;
  }
  return out;
}
async function slotsSwitch(
  c: ReleaseConfig,
  t: TargetSpec,
  env: string,
  v: Record<string, string>,
  to: { dir?: string; image?: string; release: string },
  dryRun = false,
): Promise<number> {
  const args = [
    join(HERE, "slots-cli.ts"),
    "--config",
    t.slots as string,
    env,
    t.component as string,
    "--release",
    to.release,
    ...(to.dir ? ["--dir", to.dir] : ["--image", to.image as string]),
    ...(dryRun ? ["--dry-run"] : ["--summary", join(c.state, `${env}-${t.id}.summary.json`)]),
  ];
  const wrap = t.wrap ? `${fillVars(t.wrap, v)} ` : "";
  const cmd = `${wrap}${q(process.execPath)} ${args.map(q).join(" ")}`;
  const envFile = c.envs.find((e) => e.id === env)?.vars?.watchEnv;
  return run(cmd, `${env}:${t.id}`, dryRun ? {} : watchEnv(envFile));
}
/** Install the artifact dir at `dir` once (atomic), and prune old release dirs (never one a slot link points at). */
function installDir(artifact: string, dir: string, keep: number, live: string[]): void {
  if (!existsSync(dir)) {
    mkdirSync(dirname(dir), { recursive: true });
    const tmp = `${dir}.part-${process.pid}`;
    rmSync(tmp, { recursive: true, force: true });
    cpSync(artifact, tmp, { recursive: true, verbatimSymlinks: true });
    renameSync(tmp, dir);
  }
  const parent = dirname(dir);
  const dirs = readdirSync(parent)
    .filter((n) => /^[0-9a-f]{40}$/.test(n))
    .map((n) => ({ n, at: statSync(join(parent, n)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  for (const { n } of dirs.slice(keep))
    if (n !== basename(dir) && !live.includes(n)) rmSync(join(parent, n), { recursive: true, force: true });
}

// ---- the artifact ---------------------------------------------------------------------------------------------------
async function buildArtifact(
  c: ReleaseConfig,
  commit: string,
  vars: Record<string, string>,
): Promise<Record<string, string>> {
  const a = c.artifact;
  const repo = process.cwd();
  if (a.kind === "image") {
    const label = "org.opencontainers.image.revision";
    const tag = `${a.name}:${commit}`;
    let image = sh(
      `docker image inspect --format '{{.Id}} {{index .Config.Labels "${label}"}}' ${q(tag)} 2>/dev/null`,
    ).out;
    if (image.split(" ")[1] === commit) image = image.split(" ")[0] as string;
    else {
      if (a.platform) {
        const daemon = sh("docker info --format '{{.OSType}}/{{.Architecture}}'")
          .out.replace("x86_64", "amd64")
          .replace("aarch64", "arm64");
        if (daemon !== a.platform)
          throw new Error(`docker daemon is ${daemon}, the image must be built natively for ${a.platform}`);
      }
      const work = mkdtempSync(join(c.state, "image-"));
      try {
        if (sh(`git archive ${q(commit)} | tar -x -C ${q(work)}`).code) throw new Error("git archive failed");
        const args = Object.entries(a.args ?? {}).flatMap(([k, v]) => ["--build-arg", `${k}=${fillVars(v, vars)}`]);
        const cmd = [
          "docker",
          "build",
          ...(a.platform ? ["--platform", a.platform] : []),
          ...args,
          "--label",
          `${label}=${commit}`,
          "--iidfile",
          join(work, ".iid"),
          "-t",
          tag,
          "-f",
          join(work, a.dockerfile as string),
          work,
        ];
        if ((await run(cmd.map(q).join(" "), "image")) !== 0) throw new Error("docker build failed");
        image = readFileSync(join(work, ".iid"), "utf8").trim();
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }
    if (!/^sha256:[0-9a-f]{64}$/.test(image)) throw new Error("docker build returned no image id");
    if (a.smoke && (await run(fillVars(a.smoke, { ...vars, image }, true), "smoke")) !== 0)
      throw new Error("image smoke failed");
    if (a.retain && sh(`docker image tag ${q(image)} ${q(`${a.retain}:${image.slice(7)}`)}`).code)
      throw new Error("retain tag failed");
    return { image, artifact: image };
  }
  const store = join(c.state, "artifacts", commit);
  if (!existsSync(store)) {
    const tree = join(c.state, "build", "tree");
    mkdirSync(tree, { recursive: true });
    if (!existsSync(join(tree, ".git")) && sh(`git init -q ${q(tree)}`).code) throw new Error("git init failed");
    if (sh(`git -C ${q(repo)} push -q --force ${q(tree)} ${q(`${commit}:refs/kit/build`)}`).code)
      throw new Error("git push to the build tree failed");
    if (
      sh(
        `git -C ${q(tree)} -c advice.detachedHead=false checkout -q --force --detach ${q(commit)} && git -C ${q(tree)} clean -fdxq -e node_modules -e .tsbuild`,
      ).code
    )
      throw new Error("build tree checkout failed");
    // in the build tree: the commit's own files, never the release checkout's
    const rc = await run(fillVars(a.build as string, vars), "build", { KIT_COMMIT: commit, KIT_BUILD_DIR: tree }, tree);
    if (rc) throw new Error(`build exit ${rc}`);
    const out = join(tree, fillVars(a.out as string, vars));
    if (!existsSync(out)) throw new Error(`build left no ${out}`);
    mkdirSync(dirname(store), { recursive: true });
    renameSync(out, store);
  }
  if (a.check && (await run(fillVars(a.check, { ...vars, artifact: store }, true), "check")) !== 0)
    throw new Error("artifact check refused it");
  const all = readdirSync(join(c.state, "artifacts"))
    .map((n) => ({ n, at: statSync(join(c.state, "artifacts", n)).mtimeMs }))
    .sort((x, y) => y.at - x.at);
  for (const { n } of all.slice(a.keep ?? 3))
    if (n !== commit) rmSync(join(c.state, "artifacts", n), { recursive: true, force: true });
  return { artifact: store };
}

// ---- host deps ------------------------------------------------------------------------------------------------------
export function realDeps(c: ReleaseConfig): Deps {
  const stateFile = (env: string) => join(c.state, `${env}.json`);
  const noindex = (env: string) => !!c.envs.find((e) => e.id === env)?.noindex;
  return {
    now: () => new Date(),
    log: (l) => console.log(l),
    run,
    out: (cmd) => {
      const r = sh(cmd);
      return { code: r.code, out: r.out };
    },
    readState: (env) => {
      try {
        return JSON.parse(readFileSync(stateFile(env), "utf8")) as EnvState;
      } catch {
        return {};
      }
    },
    writeState: (env, s) => {
      mkdirSync(c.state, { recursive: true });
      writeFileSync(`${stateFile(env)}.tmp`, `${JSON.stringify(s, null, 1)}\n`);
      renameSync(`${stateFile(env)}.tmp`, stateFile(env));
    },
    changed: (from, to) => {
      if (
        !from ||
        sh(`git cat-file -e ${q(`${from}^{commit}`)} && git merge-base --is-ancestor ${q(from)} ${q(to)}`).code
      )
        return null;
      const r = sh(`git diff --name-only ${q(from)} ${q(to)}`);
      return r.code ? null : r.out.split("\n").filter(Boolean);
    },
    artifact: (cfg, commit, vars) => {
      mkdirSync(cfg.state, { recursive: true });
      return buildArtifact(cfg, commit, vars);
    },
    liveId: async (cfg, t, env, v) => {
      if (t.type === "slots") return slotsLive(cfg, t, env, (realDeps(cfg).readState(env)[t.id]?.id as string) ?? null);
      if (t.type === "pages") {
        const r = await cfApi(cfg, pagesProject(t, env));
        return (((r?.canonical_deployment as Record<string, unknown>) ?? {}).id as string) ?? null;
      }
      const r = sh(fillVars(t.live as string, v, false));
      return r.code === 0 && lastLine(r.out) ? lastLine(r.out) : null;
    },
    prepare: async (cfg, t, env, v) => {
      const out = siteOut(cfg, t, env, v.commit as string);
      rmSync(out, { recursive: true, force: true });
      mkdirSync(dirname(out), { recursive: true });
      const build = (typeof t.build === "string" ? t.build : t.build?.[env]) ?? "";
      return run(fillVars(build, { ...v, out }), `${env}:${t.id}:build`);
    },
    deploy: async (cfg, t, env, v) => {
      if (t.type === "slots") {
        const comp = slotsCfg(t).components[t.component as string];
        if (comp?.driver === "systemd") {
          const dir = fillVars(t.dir as string, v);
          const cfgS = slotsCfg(t);
          const live = Object.values(cfgS.components)
            .filter((x) => x.link && cfgS.envs[env])
            .map((x) => {
              try {
                return basename(
                  resolve(cfgS.envs[env]!.root, readlinkSync(join(cfgS.envs[env]!.root, x.link as string))),
                );
              } catch {
                return "";
              }
            });
          installDir(v.artifact as string, dir, cfg.artifact.keep ?? 3, live);
          return slotsSwitch(cfg, t, env, v, { dir, release: basename(dir) });
        }
        return slotsSwitch(cfg, t, env, v, { image: v.image as string, release: v.version as string });
      }
      if (t.type === "pages") {
        const src = t.build ? siteOut(cfg, t, env, v.commit as string) : fillVars(t.site as string, v);
        const tmp = mkdtempSync(join(cfg.state, "publish-"));
        const publish = join(tmp, "site");
        try {
          publishCopy(src, publish, noindex(env));
          const before = typeof t.before === "string" ? t.before : t.before?.[env];
          if (before) {
            const rc = await run(fillVars(before, { ...v, publish, site: src }), `${env}:${t.id}:before`);
            if (rc) return rc;
          }
          stripMaps(publish);
          const { token, account } = cloudflare(cfg);
          return await run(
            `wrangler pages deploy ${q(publish)} --project-name ${q(pagesProject(t, env))} --branch main --commit-hash ${q(v.commit as string)} --commit-dirty=true`,
            `${env}:${t.id}`,
            {
              ...(token ? { CLOUDFLARE_API_TOKEN: token } : {}),
              ...(account ? { CLOUDFLARE_ACCOUNT_ID: account } : {}),
            },
          );
        } catch (e) {
          console.error(`[${env}:${t.id}] ${String((e as Error).message ?? e)}`);
          return 1;
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      }
      if (t.build && typeof t.build === "string") {
        const rc = await run(fillVars(t.build, v, true), `${env}:${t.id}:build`);
        if (rc) return rc;
      }
      return run(fillVars(t.deploy as string, v, true), `${env}:${t.id}`);
    },
    restore: async (cfg, t, env, previous, v) => {
      if (t.type === "slots") {
        const comp = slotsCfg(t).components[t.component as string];
        if (comp?.driver === "systemd") {
          const dir = fillVars(t.dir as string, { ...v, commit: previous });
          if (!existsSync(dir)) return 1;
          return slotsSwitch(cfg, t, env, v, { dir, release: previous });
        }
        return slotsSwitch(cfg, t, env, v, { image: previous, release: `rollback-${previous.slice(7, 19)}` });
      }
      if (t.type === "pages")
        return (await cfApi(cfg, `${pagesProject(t, env)}/deployments/${previous}/rollback`, "POST")) ? 0 : 1;
      return run(fillVars(t.restore as string, { ...v, previous }, true), `${env}:${t.id}:restore`);
    },
    restorable: async (cfg, t, env, current, v) => {
      if (t.type === "slots") {
        const comp = slotsCfg(t).components[t.component as string];
        if (comp?.driver === "systemd") {
          const dir = fillVars(t.dir as string, { ...v, commit: current });
          return existsSync(dir) && (await slotsSwitch(cfg, t, env, v, { dir, release: current }, true)) === 0;
        }
        const retain = cfg.artifact.retain
          ? ` && docker image inspect ${q(`${cfg.artifact.retain}:${current.slice(7)}`)} >/dev/null`
          : "";
        return sh(`docker image inspect ${q(current)} >/dev/null${retain}`).code === 0;
      }
      if (t.type === "pages") return !!(await cfApi(cfg, `${pagesProject(t, env)}/deployments/${current}`));
      return !t.check || sh(fillVars(t.check, { ...v, current }, true)).code === 0;
    },
    fetch: async (url) => {
      const r = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { "cache-control": "no-cache" } });
      const headers: Record<string, string> = {};
      r.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      return { status: r.status, body: await r.text(), headers };
    },
    sleep: (ms) => Bun.sleep(ms),
    env: process.env,
    touch: (f) => writeFileSync(f, ""),
  };
}

// ---- verbs ----------------------------------------------------------------------------------------------------------
export function plan(c: ReleaseConfig, d: Pick<Deps, "readState" | "changed">, commit: string): string[] {
  const lines: string[] = [];
  for (const t of c.targets) {
    if (t.type === "slots") {
      const cfg = slotsCfg(t);
      if (!cfg.components[t.component as string])
        throw new Error(`target ${t.id}: no component ${t.component} in ${t.slots}`);
      for (const e of targetEnvs(c, t)) if (!cfg.envs[e]) throw new Error(`target ${t.id}: ${t.slots} has no env ${e}`);
    }
  }
  const last = c.envs[c.envs.length - 1]?.id as string;
  const st = d.readState(last);
  const sel = selectTargets(c, (t) => d.changed(st[t.id]?.commit ?? null, commit));
  for (const t of c.targets)
    lines.push(
      `${t.id} (${t.type}) envs ${targetEnvs(c, t).join(">")}: ${sel.includes(t) ? "selected" : "unchanged"} since ${st[t.id]?.commit?.slice(0, 12) ?? "unknown"}`,
    );
  return lines;
}

export interface InstallOps {
  read(p: string): Buffer | null;
  write(p: string, data: Buffer, mode: number): void;
  remove(p: string): void;
  link(p: string): string | null;
  setLink(p: string, to: string): void;
  systemctl(args: string[]): number;
  exec(argv: string[]): number;
  mkdir(p: string): void;
  log(l: string): void;
  unitDir: string;
  /** Root of host-release installs (`/opt`). */
  releaseRoot: string;
}

/** Host wiring from `host`: returns 0 done/clean, 1 drift (check) or failure. */
export function install(c: ReleaseConfig, repo: string, mode: "install" | "check" | "dry-run", o: InstallOps): number {
  const h = c.host;
  if (!h) {
    o.log("install: no host section");
    return 0;
  }
  const write = mode === "install";
  const drift: string[] = [];
  if (
    h.release &&
    write &&
    o.exec(["host-release", "install", c.product, "--repo", repo, "--ref", "HEAD", "--keep", "3"])
  )
    return 1;
  if (h.release && !write && o.exec(["host-release", "check", c.product]))
    drift.push(`release /opt/${c.product}/current`);
  for (const d of h.dirs ?? []) if (write) o.mkdir(d);
  const same = (a: Buffer | null, b: Buffer | null) => !!a && !!b && a.equals(b);
  for (const f of h.files ?? []) {
    const src = o.read(join(repo, f.from));
    if (!src) throw new Error(`host.files: ${f.from} missing`);
    if (same(src, o.read(f.to))) continue;
    drift.push(f.to);
    if (write) o.write(f.to, src, Number.parseInt(f.mode ?? "644", 8));
  }
  const changed: string[] = [];
  if (h.units && h.release) {
    // units rendered from the installed release by host-release (paths of the checkout point at the release)
    const cur = join(o.releaseRoot, c.product, "current", h.units);
    for (const name of readdirSync(join(repo, h.units)).sort()) {
      // the installed release's copy (what production runs); a unit it does not have yet comes from this checkout
      const src = existsSync(join(cur, name)) ? join(cur, name) : join(repo, h.units, name);
      const argv = ["host-release", "render", c.product, src, join(o.unitDir, name), "--from", repo];
      for (const f of h.from ?? []) argv.push("--from", f);
      if (write) {
        if (o.exec(argv)) return 1;
        changed.push(name);
      } else if (o.exec([...argv, "--check"])) drift.push(name);
    }
  } else if (h.units) {
    const root = join(repo, h.units);
    for (const name of readdirSync(root).sort()) {
      const src = join(root, name);
      const files = statSync(src).isDirectory() ? readdirSync(src).map((f) => join(name, f)) : [name];
      for (const rel of files) {
        const data = o.read(join(root, rel)) as Buffer;
        if (same(data, o.read(join(o.unitDir, rel)))) continue;
        drift.push(rel);
        changed.push(name.replace(/\.d$/, ""));
        if (write) o.write(join(o.unitDir, rel), data, 0o644);
      }
    }
  }
  const removed: string[] = [];
  for (const name of h.retired ?? []) {
    if (!o.read(join(o.unitDir, name)) && !o.link(join(o.unitDir, name)) && !existsSync(join(o.unitDir, name)))
      continue;
    removed.push(name);
    drift.push(`retired ${name}`);
    if (write) {
      if (!/\.(d|slice)$/.test(name)) o.systemctl(["disable", "--now", "--quiet", name]);
      o.remove(join(o.unitDir, name));
    }
  }
  for (const l of h.links ?? []) {
    if (o.link(l.link) === l.to) continue;
    drift.push(l.link);
    if (write) o.setLink(l.link, l.to);
  }
  if (write) {
    if (changed.length || removed.length) o.systemctl(["daemon-reload"]);
    for (const u of h.enable ?? [])
      o.systemctl(
        u.endsWith(".timer") || h.start?.includes(u) ? ["enable", "--now", "--quiet", u] : ["enable", "--quiet", u],
      );
    for (const u of h.restartOnChange ?? []) if (changed.includes(u)) o.systemctl(["restart", u]);
  } else {
    for (const u of h.enable ?? []) if (o.systemctl(["is-enabled", "--quiet", u])) drift.push(`${u} not enabled`);
  }
  if (mode === "install") {
    o.log(`install: ${drift.length ? `${drift.length} written/changed: ${drift.join(", ")}` : "nothing to change"}`);
    return 0;
  }
  o.log(drift.length ? `install --check: drift: ${drift.join(", ")}` : "install --check: clean");
  return drift.length ? 1 : 0;
}

const realInstallOps = (unitDir = process.env.KIT_UNIT_DIR ?? "/etc/systemd/system"): InstallOps => ({
  read: (p) => {
    try {
      return readFileSync(p);
    } catch {
      return null;
    }
  },
  write: (p, data, mode) => {
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.kit-${process.pid}`;
    writeFileSync(tmp, data, { mode });
    renameSync(tmp, p);
  },
  remove: (p) => rmSync(p, { recursive: true, force: true }),
  link: (p) => {
    try {
      return readlinkSync(p);
    } catch {
      return null;
    }
  },
  setLink: (p, to) => {
    const tmp = `${p}.kit-${process.pid}`;
    symlinkSync(to, tmp);
    renameSync(tmp, p);
  },
  systemctl: (args) => spawnSync("systemctl", args, { stdio: "inherit" }).status ?? 1,
  exec: (argv) => spawnSync(argv[0] as string, argv.slice(1), { stdio: ["ignore", "ignore", "inherit"] }).status ?? 1,
  mkdir: (p) => mkdirSync(p, { recursive: true }),
  log: (l) => console.log(l),
  unitDir,
  releaseRoot: process.env.HOST_RELEASE_ROOT ?? "/opt",
});

if (import.meta.main) {
  assertPin(import.meta.dir);
  const args = process.argv.slice(2);
  const verb = args[0];
  const flags = new Set(args.filter((a) => a.startsWith("--")));
  const file = args.slice(1).find((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--until");
  const usage = () => {
    console.error(
      "usage: product-release-cli.ts run|backup|rollback [--check]|plan|status|install [--check|--dry-run] <release.json>",
    );
    process.exit(2);
  };
  if (!file || !verb) usage();
  let cfg: ReleaseConfig;
  try {
    cfg = parseReleaseConfig(readFileSync(file as string, "utf8"));
  } catch (e) {
    console.error(String((e as Error).message ?? e));
    process.exit(2);
  }
  const until = args.includes("--until") ? args[args.indexOf("--until") + 1] : undefined;
  const commit = process.env.KIT_COMMIT || sh("git rev-parse HEAD").out;
  switch (verb) {
    case "run": {
      // --until <env>: only the environments up to that one (a branch on staging; production is never touched)
      if (until) {
        const i = cfg.envs.findIndex((e) => e.id === until);
        if (i < 0 || i === cfg.envs.length - 1) {
          console.error(
            `product-release: --until needs an environment before the last one (${cfg.envs
              .slice(0, -1)
              .map((e) => e.id)
              .join(", ")})`,
          );
          process.exit(2);
        }
        cfg = { ...cfg, envs: cfg.envs.slice(0, i + 1).map((e) => ({ ...e, ready: false })) };
        process.env.KIT_COMMIT = commit;
        delete process.env.KIT_READY;
      }
      if (!process.env.KIT_COMMIT) {
        console.error("product-release: KIT_COMMIT not set (run through kit release)");
        process.exit(1);
      }
      process.exit((await release(cfg, realDeps(cfg))).exit);
      break;
    }
    case "backup":
      if (!cfg.backup) {
        console.error("product-release: no backup command in release.json");
        process.exit(1);
      }
      process.exit(await run(fillVars(cfg.backup, baseVars(cfg, commit, commit)), "backup"));
      break;
    case "rollback":
      process.exit(flags.has("--check") ? await rollbackCheck(cfg, realDeps(cfg)) : await rollback(cfg, realDeps(cfg)));
      break;
    case "plan":
      try {
        for (const l of plan(cfg, realDeps(cfg), commit)) console.log(l);
        console.log(
          `plan: ${file} valid (${cfg.targets.length} targets, envs ${cfg.envs.map((e) => e.id).join(" > ")})`,
        );
      } catch (e) {
        console.error(`plan: ${String((e as Error).message ?? e)}`);
        process.exit(1);
      }
      break;
    case "status":
      for (const env of cfg.envs) {
        const d = realDeps(cfg);
        const st = d.readState(env.id);
        const ev = envVars(cfg, env, baseVars(cfg, commit, commit));
        for (const t of cfg.targets.filter((t) => targetEnvs(cfg, t).includes(env.id)))
          console.log(
            `${env.id} ${t.id}: live ${(await d.liveId(cfg, t, env.id, ev)) ?? "unknown"}, released ${st[t.id]?.commit?.slice(0, 12) ?? "-"} (${st[t.id]?.at ?? "never"})`,
          );
      }
      break;
    case "install":
      process.exit(
        install(
          cfg,
          process.cwd(),
          flags.has("--check") ? "check" : flags.has("--dry-run") ? "dry-run" : "install",
          realInstallOps(),
        ),
      );
      break;
    default:
      usage();
  }
}
