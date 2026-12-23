/**
 * Multi-target product release (release-contract.md rules 7-8): ONE artifact of a commit goes to N targets of
 * different kinds (`slots`: a blue/green or hand-off switch of the Kit slots switch, systemd or compose; `pages`: a
 * static site on Cloudflare Pages; `command`: the product's own commands), environment by environment (staging, then
 * production), each target diffed from the commit IT last went live with. The product declares it in one JSON file
 * (`release.json`) and keeps no release glue. CLI: `product-release-cli.ts`; host side: `install`.
 *
 * Order of one run:
 *   1. selection: per target, `git diff <that target's last live commit in the last env>..<commit>` against its
 *      `changed` regex (plus `always`, plus the ids a `select` command prints); unknown or non-ancestor = selected.
 *   2. the artifact, once: `dir` (the build command in a warm clean worktree of the commit, `out` kept under
 *      <state>/artifacts/<sha>) or `image` (docker build of `git archive <commit>`, revision label, smoke, retained
 *      under `<retain>:<image hex>`). Pages builds per environment (`build` with {out}) also run here, before any switch.
 *   3. per environment in order: freeze check, `before` hooks (each distinct filled command once), the targets
 *      (consecutive targets with the same `stage` run side by side), the environment's `verify` (URL + JSON field
 *      and headers, retried), `after` hooks. `$KIT_READY` is touched right before the first environment with
 *      `ready: true` (Tier A: nothing user-visible moved before that).
 *   4. `$KIT_RESULT` with the live ids of the last environment's targets; state `<state>/<env>.json` per target
 *      {commit, id, previous}: the per-target last-deployed marker and the Tier A rollback point.
 * Exit (release contract): 0 live/noop; 4 unchanged (build, an earlier environment, a freeze-only run or a failure
 * before any switch of the last environment); 5 restored when every switched target of the last environment is back
 * on its previous id and restores itself (slots); 1 otherwise (held for a person, no second automatic undo).
 */
import { type ReleaseTarget, writeResult } from "./release-result.ts";

export type TargetType = "slots" | "pages" | "command";
/** A hook: one command for every environment, or one per environment id. */
export type Hook = string | Record<string, string>;

/** Remote site build (TargetSpec.buildq). */
export interface SiteBuildq {
  /** build-run --cap (e.g. "linux,bun"), --mem GB, --cpus N. */
  cap?: string;
  mem?: number;
  cpus?: number;
  /**
   * Per environment (or one for all): a release-host command writing the job's credentials file `{file}` as
   * `KEY=<base64 of the value>` lines (mode 0600); the job exports them before `build`. Only for values the build
   * really bakes in (public client keys); never deploy tokens.
   */
  secret?: Hook;
}

export interface TargetSpec {
  id: string;
  type: TargetType;
  /** Regex over changed paths that selects the target. */
  changed: string;
  /** Consecutive targets with the same stage run side by side (default: each alone, in declared order). */
  stage?: number;
  /** Only these environments (default: every environment). */
  envs?: string[];
  before?: Hook;
  after?: Hook;
  /**
   * Release freeze of this target in the last environment (it waits for the next release; earlier environments still
   * get it). Only a person (no `KIT_JOB`) may lift it, through `override`.
   */
  freeze?: Freeze;
  // slots
  slots?: string;
  component?: string;
  /** systemd slots: where the artifact is installed (placeholders; must end in {commit}). */
  dir?: string;
  /** Command prefix for the switch (e.g. a secrets runner), placeholders allowed. */
  wrap?: string;
  /**
   * slots: a refused switch (exit 4: the previous color still drains, nothing touched) defers this target to the
   * next release instead of failing it (its marker does not move).
   */
  deferOnRefuse?: boolean;
  // pages
  project?: Record<string, string>;
  /** pages: the static dir of the artifact (`dir` artifact) or {out} of `build`. */
  site?: string;
  /** pages: per-environment build writing the site into {out} (runs before any switch). */
  build?: Hook;
  /**
   * pages: run `build` on the build queue instead of the release host (build-run: the commit's tree, `{out}` = the
   * job's output folder, fetched back). The build must need no credentials beyond what `secret` hands it; deploy
   * tokens stay on the release host.
   */
  buildq?: SiteBuildq;
  /**
   * pages: repo-relative directory holding the site's `functions/` folder (Pages Functions: `/go`, `/touch`, ...);
   * wrangler runs there so the deployment carries them. A deployment without Functions after one with them (or with
   * this set) is restored at once and the target fails (static-only uploads used to drop the routes silently).
   */
  functions?: string;
  // command
  live?: string;
  deploy?: string;
  restore?: string;
  check?: string;
  selfRestores?: boolean;
}

export interface Freeze {
  /** IANA time zone of the window. */
  tz: string;
  /** Start and end as `<weekday 1-7, Monday=1> HH:MM`. */
  from: string;
  to: string;
  /** Command that may lift the freeze for a run by a person (exit 0); never asked inside an autopilot job. */
  override?: string;
}

export interface VerifySpec {
  url: string;
  /** JSON field of the body that must equal the filled `equals`. */
  field?: string;
  equals?: string;
  /** Response headers that must contain these values (case-insensitive). */
  headers?: Record<string, string>;
  /** Accepted statuses (default any 2xx). Set = redirects are not followed, so a 302 route can be asserted. */
  status?: number[];
  /** Request method (default GET), e.g. `DELETE` for a route that only answers writes. */
  method?: string;
  tries?: number;
  /** Only when one of these targets went out in this environment (default: always). */
  targets?: string[];
}

export interface EnvSpec {
  id: string;
  /** Tier A: `$KIT_READY` is touched right before this environment (the first one with real users). */
  ready?: boolean;
  /** Pages builds must carry robots `Disallow: /` (a staging site never gets indexed). */
  noindex?: boolean;
  /** Placeholders of this environment; `watchEnv` = a file with WATCH_URL + WATCH_TOKEN for the switch's error check. */
  vars?: Record<string, string>;
  verify?: VerifySpec[];
  /**
   * Blocking check after `verify` (e.g. `bun run kit release smoke --staging`: the critical user flows on staging);
   * a failure stops the release here (exit 4 before the last environment).
   */
  check?: string;
  after?: string;
}

export interface ArtifactSpec {
  kind: "dir" | "image";
  /** dir: build command run in a clean worktree of the commit; image: unused. */
  build?: string;
  /** dir: path (in the worktree) the build leaves the artifact in. */
  out?: string;
  /** Refuses the artifact when it exits non-zero ({artifact} filled). */
  check?: string;
  /** Prints the version string of the commit (default: the full sha). */
  version?: string;
  /** image: Dockerfile path, platform, build args, image name, smoke command, retention name. */
  dockerfile?: string;
  platform?: string;
  args?: Record<string, string>;
  name?: string;
  smoke?: string;
  retain?: string;
  /** Artifacts kept (default 3). */
  keep?: number;
  /**
   * Build the artifact on the build queue instead of the release host: `dir` = `build` in the job's checkout of the
   * commit, `out` comes back; `image` = docker build in a `docker` job (own engine), the image comes back as a
   * `docker save` stream and is loaded here (same image id). cap/mem/cpus as a site build's; no credentials go along.
   * The build queue unavailable (exit 75/76/255) = the build runs here as before, logged.
   */
  buildq?: ArtifactBuildq;
}

/** Remote artifact build (ArtifactSpec.buildq): build-run --cap, --mem GB, --cpus N. */
export interface ArtifactBuildq {
  cap?: string;
  mem?: number;
  cpus?: number;
}

export interface ReleaseConfig {
  product: string;
  /** Directory of the per-environment state files, artifacts and build tree. */
  state: string;
  always?: string;
  select?: string;
  artifact: ArtifactSpec;
  envs: EnvSpec[];
  targets: TargetSpec[];
  vars?: Record<string, string>;
  /** Tier A `release.backup` command. */
  backup?: string;
  /** Cloudflare credentials file (KEY=VALUE lines) when they are not in the environment. */
  cloudflareEnv?: string;
  host?: HostSpec;
}

/** Host wiring installed by `install` (units, files, links, timers): the product keeps no installer of its own. */
export interface HostSpec {
  /** Directory of unit files and drop-in dirs copied into the unit dir. */
  units?: string;
  /** Files copied as is: {from (repo path), to (absolute), mode?}. */
  files?: { from: string; to: string; mode?: string }[];
  /** Symlinks: {link (absolute), to (absolute)}. */
  links?: { link: string; to: string }[];
  /** Units enabled (and started when a timer or listed in `start`). */
  enable?: string[];
  start?: string[];
  /** Restarted when their unit file changed (e.g. a journal shipper that resumes from a cursor). */
  restartOnChange?: string[];
  /** Units of an older setup: stopped, disabled, removed. */
  retired?: string[];
  /**
   * `host-release install <product>` of the commit first (production never runs from a checkout); units are then
   * rendered from the installed release (`host-release render`: these checkout path prefixes point at it, with an
   * "installed from" header) instead of copied.
   */
  release?: boolean;
  from?: string[];
  /** Directories created. */
  dirs?: string[];
}

const ID = /^[a-z][a-z0-9-]*$/;

/** Shape-check release.json; throws with the first problem. Pure. */
export function parseReleaseConfig(text: string): ReleaseConfig {
  const c = JSON.parse(text) as Partial<ReleaseConfig>;
  const need = (ok: unknown, what: string) => {
    if (!ok) throw new Error(`release.json: ${what}`);
  };
  need(c && typeof c.product === "string" && ID.test(c.product), "product (lowercase id) is required");
  need(typeof c.state === "string" && c.state.startsWith("/"), "state (absolute dir) is required");
  need(c.artifact && (c.artifact.kind === "dir" || c.artifact.kind === "image"), "artifact.kind is dir or image");
  if (c.artifact?.kind === "dir") need(c.artifact.build && c.artifact.out, "a dir artifact needs build and out");
  if (c.artifact?.kind === "image")
    need(c.artifact.dockerfile && c.artifact.name, "an image artifact needs dockerfile and name");
  if (c.artifact?.buildq !== undefined) {
    const b = c.artifact.buildq as ArtifactBuildq & { secret?: unknown };
    need(b && typeof b === "object" && b.secret === undefined, "artifact.buildq is an object (cap, mem, cpus)");
    need(b.cap === undefined || /^[A-Za-z0-9_.,:<>=-]+$/.test(b.cap), "artifact.buildq.cap");
    for (const k of ["mem", "cpus"] as const)
      need(b[k] === undefined || (Number.isInteger(b[k]) && (b[k] as number) > 0), `artifact.buildq.${k}`);
  }
  need(Array.isArray(c.envs) && c.envs.length, "envs[] is required");
  const envs = new Set<string>();
  for (const e of c.envs ?? []) {
    need(
      typeof e?.id === "string" && /^[a-z][a-z0-9_-]*$/.test(e.id) && !envs.has(e.id),
      `bad or duplicate env ${e?.id}`,
    );
    envs.add(e.id);
    for (const v of e.verify ?? []) {
      need(typeof v?.url === "string" && v.url, `env ${e.id}: verify[].url`);
      if (v.status !== undefined)
        need(
          Array.isArray(v.status) && v.status.length && v.status.every((n) => Number.isInteger(n)),
          `env ${e.id}: verify[].status is a list of status codes`,
        );
    }
  }
  need(Array.isArray(c.targets) && c.targets.length, "targets[] is required");
  const ids = new Set<string>();
  for (const t of c.targets ?? []) {
    need(typeof t?.id === "string" && ID.test(t.id) && !ids.has(t.id), `bad or duplicate target ${t?.id}`);
    ids.add(t.id);
    need(["slots", "pages", "command"].includes(t.type), `target ${t.id}: type is slots, pages or command`);
    need(typeof t.changed === "string", `target ${t.id}: changed (regex) is required`);
    new RegExp(t.changed);
    for (const e of t.envs ?? []) need(envs.has(e), `target ${t.id}: unknown env ${e}`);
    if (t.type === "slots") {
      need(t.slots && t.component, `target ${t.id}: slots needs slots (config) and component`);
      if (c.artifact?.kind === "dir") need(t.dir?.endsWith("{commit}"), `target ${t.id}: dir must end in {commit}`);
    }
    if (t.type === "pages") {
      need(t.project && typeof t.project === "object", `target ${t.id}: pages needs project per env`);
      for (const e of targetEnvs(c as ReleaseConfig, t)) need(t.project?.[e], `target ${t.id}: no project for ${e}`);
      need(t.site || t.build, `target ${t.id}: pages needs site or build`);
      if (t.buildq !== undefined) {
        const b = t.buildq as SiteBuildq;
        need(t.build && b && typeof b === "object", `target ${t.id}: buildq needs build and is an object`);
        need(b.cap === undefined || /^[A-Za-z0-9_.,:<>=-]+$/.test(b.cap), `target ${t.id}: buildq.cap`);
        for (const k of ["mem", "cpus"] as const)
          need(b[k] === undefined || (Number.isInteger(b[k]) && (b[k] as number) > 0), `target ${t.id}: buildq.${k}`);
      }
      if (t.functions !== undefined)
        need(
          typeof t.functions === "string" && t.functions && !t.functions.startsWith("/") && !t.functions.includes(".."),
          `target ${t.id}: functions is a repo-relative directory`,
        );
    }
    if (t.type === "command")
      need(t.live && t.deploy && t.restore, `target ${t.id}: command needs live, deploy, restore`);
    if (t.freeze) need(parseWhen(t.freeze.from) && parseWhen(t.freeze.to) && t.freeze.tz, `target ${t.id}: freeze`);
  }
  if (c.always) new RegExp(c.always);
  return c as ReleaseConfig;
}

export const targetEnvs = (c: ReleaseConfig, t: TargetSpec): string[] =>
  c.envs.map((e) => e.id).filter((e) => !t.envs || t.envs.includes(e));

/** `{name}` placeholders: known ones are filled (shell-quoted when `quote`), unknown ones stay. Pure. */
export function fillVars(text: string, vars: Record<string, string>, quote = false): string {
  return text.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (m, k: string) => {
    if (!(k in vars)) return m;
    const v = vars[k] as string;
    return quote ? `'${v.replace(/'/g, "'\\''")}'` : v;
  });
}

export const hookFor = (h: Hook | undefined, env: string): string | null =>
  !h ? null : typeof h === "string" ? h : (h[env] ?? null);

/** Targets the change selects: per target the paths changed since ITS last commit (`changedOf`). Pure. */
export function selectTargets(
  c: ReleaseConfig,
  changedOf: (t: TargetSpec) => string[] | null,
  extra: string[] | null = [],
): TargetSpec[] {
  return c.targets.filter((t) => {
    if (extra === null || extra.includes(t.id)) return true;
    const changed = changedOf(t);
    if (changed === null) return true; // unknown base: deploy it
    if (c.always && changed.some((p) => new RegExp(c.always as string).test(p))) return true;
    return changed.some((p) => new RegExp(t.changed).test(p));
  });
}

const WHEN = /^([1-7]) ([01]\d|2[0-3]):([0-5]\d)$/;
const parseWhen = (s: string): number | null => {
  const m = WHEN.exec(s ?? "");
  return m ? (Number(m[1]) - 1) * 1440 + Number(m[2]) * 60 + Number(m[3]) : null;
};

/** Minute of the week (Monday 00:00 = 0) of `at` in `tz`. Pure. */
export function weekMinute(at: Date, tz: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const day = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(parts.weekday as string);
  return day * 1440 + Number(parts.hour) * 60 + Number(parts.minute);
}

/** Inside the freeze window (the window may wrap over the week's end). Pure. */
export function inFreeze(f: Freeze, at: Date): boolean {
  const from = parseWhen(f.from) as number,
    to = parseWhen(f.to) as number,
    now = weekMinute(at, f.tz);
  return from <= to ? now >= from && now < to : now >= from || now < to;
}

/** A verify response matches (status 2xx, JSON field, headers). Pure. */
export function verifyMatches(
  v: VerifySpec,
  status: number,
  body: string,
  headers: Record<string, string>,
  vars: Record<string, string>,
): string | null {
  if (v.status ? !v.status.includes(status) : status < 200 || status >= 300) return `status ${status}`;
  if (v.field) {
    let got: unknown;
    try {
      got = (JSON.parse(body) as Record<string, unknown>)[v.field];
    } catch {
      return "body is not JSON";
    }
    const want = fillVars(v.equals ?? "{commit}", vars);
    if (String(got ?? "") !== want) return `${v.field} is ${String(got ?? "").slice(0, 80)}, want ${want}`;
  }
  for (const [k, want] of Object.entries(v.headers ?? {})) {
    const got = headers[k.toLowerCase()] ?? "";
    if (!got.toLowerCase().includes(want.toLowerCase())) return `header ${k}: ${got.slice(0, 80) || "missing"}`;
  }
  return null;
}

/** The contract verdict after a failed step of the last environment. Pure. */
export function failureVerdict(
  specs: TargetSpec[],
  switched: string[],
  prev: Record<string, string | null>,
  now: Record<string, string | null>,
): { exit: 1 | 4 | 5; state: "unchanged" | "restored" | "live" } {
  if (!switched.length) return { exit: 4, state: "unchanged" };
  const back = switched.every((id) => now[id] && now[id] === prev[id]);
  const self = switched.every((id) => {
    const t = specs.find((s) => s.id === id);
    // pages: a failed upload never moved the canonical deployment; the Functions guard restores its own switch
    return t?.type === "slots" || t?.type === "pages" || t?.selfRestores;
  });
  if (back && self) return { exit: 5, state: "restored" };
  return { exit: 1, state: "live" };
}

/**
 * Pages Functions guard. Pure: why a new Pages deployment must not stay live, or null. `declared` = the target sets
 * `functions`; `before` / `after` = the previous and the new canonical deployment use Functions (null = unknown).
 */
export function pagesFunctionsLost(declared: boolean, before: boolean | null, after: boolean | null): string | null {
  if (after !== false) return null;
  if (declared) return "the target declares functions but the new deployment has none";
  if (before) return "the live deployment ran Functions and the new one has none (set the target's functions dir)";
  return null;
}

/** Group targets into runs of the same `stage` (side by side), keeping declared order. Pure. */
export function stages(ts: TargetSpec[]): TargetSpec[][] {
  const out: TargetSpec[][] = [];
  for (const t of ts) {
    const last = out[out.length - 1];
    if (last && t.stage !== undefined && last[0]?.stage === t.stage) last.push(t);
    else out.push([t]);
  }
  return out;
}

export interface TargetState {
  /** The commit this target runs ("" = unknown: the next release selects it). */
  commit: string;
  id: string | null;
  /** What it ran before its last release (the Tier A rollback point) and that commit. */
  previous: string | null;
  previousCommit?: string | null;
  at: string;
}
export type EnvState = Record<string, TargetState>;

/** What the engine needs from the host (tests replace all of it). */
export interface Deps {
  now(): Date;
  log(line: string): void;
  /** Run a shell command; output streamed with a label. */
  run(cmd: string, label: string, env?: Record<string, string>): Promise<number>;
  /** Run a shell command and capture its last stdout line. */
  out(cmd: string): { code: number; out: string };
  readState(env: string): EnvState;
  writeState(env: string, s: EnvState): void;
  /** Changed paths between two commits; null when the base is unknown or not an ancestor. */
  changed(from: string | null, to: string): string[] | null;
  artifact(c: ReleaseConfig, commit: string, vars: Record<string, string>): Promise<Record<string, string>>;
  /** Live id of a target in an environment (null = unknown). */
  liveId(c: ReleaseConfig, t: TargetSpec, env: string, vars: Record<string, string>): Promise<string | null>;
  /** Prepare (pages builds) before any switch. */
  prepare(c: ReleaseConfig, t: TargetSpec, env: string, vars: Record<string, string>): Promise<number>;
  deploy(c: ReleaseConfig, t: TargetSpec, env: string, vars: Record<string, string>): Promise<number>;
  restore(
    c: ReleaseConfig,
    t: TargetSpec,
    env: string,
    previous: string,
    vars: Record<string, string>,
  ): Promise<number>;
  restorable(
    c: ReleaseConfig,
    t: TargetSpec,
    env: string,
    current: string,
    vars: Record<string, string>,
  ): Promise<boolean>;
  fetch(
    url: string,
    init?: { method?: string; redirect?: "follow" | "manual" },
  ): Promise<{ status: number; body: string; headers: Record<string, string> }>;
  sleep(ms: number): Promise<void>;
  env: Record<string, string | undefined>;
  touch(file: string): void;
}

export interface RunOutcome {
  exit: 0 | 1 | 4 | 5;
  state: "live" | "noop" | "unchanged" | "restored";
  targets: ReleaseTarget[];
  note?: string;
  deferred: string[];
}

const short = (s: string | null | undefined) => (s ? s.slice(0, 12) : "-");

/** Base variables of a run. */
export function baseVars(c: ReleaseConfig, commit: string, version: string): Record<string, string> {
  return {
    ...(c.vars ?? {}),
    product: c.product,
    commit,
    sha7: commit.slice(0, 7),
    sha12: commit.slice(0, 12),
    version,
    state: c.state,
  };
}

export const envVars = (_c: ReleaseConfig, env: EnvSpec, base: Record<string, string>): Record<string, string> => ({
  ...base,
  ...(env.vars ?? {}),
  env: env.id,
});

/** The release (`run`). */
export async function release(c: ReleaseConfig, d: Deps): Promise<RunOutcome> {
  const commit = d.env.KIT_COMMIT ?? "";
  const lastEnv = c.envs[c.envs.length - 1] as EnvSpec;
  const t0 = d.now().getTime();
  const secs = () => Math.round((d.now().getTime() - t0) / 1000);
  const fallback = d.env.KIT_LAST_DEPLOYED || null;
  const prodState = d.readState(lastEnv.id);
  const changedOf = (t: TargetSpec) => d.changed(prodState[t.id]?.commit ?? fallback, commit);
  let extra: string[] | null = [];
  if (c.select) {
    const from = fallback ?? `${commit}^1`;
    const r = d.out(fillVars(c.select, { from, commit }, true));
    extra =
      r.code === 0
        ? r.out
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
        : null;
  }
  const specs = selectTargets(c, changedOf, extra);
  const result = (o: Omit<RunOutcome, "deferred"> & { deferred?: string[] }): RunOutcome => {
    writeResult({
      state: o.state,
      targets: o.targets,
      phases: { release: secs() },
      ...(o.note ? { note: o.note.slice(0, 300) } : {}),
    });
    return { deferred: [], ...o };
  };
  if (!specs.length) {
    d.log(`release: ${short(commit)} changes no target: nothing to deploy`);
    return result({ exit: 0, state: "noop", targets: [], note: "no target changed" });
  }
  d.log(`release: ${short(commit)} -> ${specs.map((t) => t.id).join(" ")}`);
  const version = c.artifact.version ? d.out(fillVars(c.artifact.version, { commit }, true)).out || commit : commit;
  let vars = baseVars(c, commit, version);

  // Production ids before anything moves (rollback point + result evidence).
  const lastSpecs = specs.filter((t) => targetEnvs(c, t).includes(lastEnv.id));
  const lastVars = envVars(c, lastEnv, vars);
  const prev: Record<string, string | null> = {};
  for (const t of lastSpecs) prev[t.id] = await d.liveId(c, t, lastEnv.id, lastVars);
  const cur: Record<string, string | null> = { ...prev };
  const targets = (restored: string[] = []) =>
    lastSpecs.map(
      (t): ReleaseTarget => ({
        id: t.id,
        previous: prev[t.id] ?? null,
        current: cur[t.id] ?? null,
        rollback: "pointer",
        ...(restored.includes(t.id) ? { restored: cur[t.id] ?? null } : {}),
      }),
    );
  const unchanged = (why: string) => {
    d.log(`release: ${short(commit)} not released: ${why} (production unchanged)`);
    return result({ exit: 4, state: "unchanged", targets: targets().filter((t) => t.previous), note: why });
  };

  // 1. the artifact + per-env site builds, before any switch
  try {
    vars = { ...vars, ...(await d.artifact(c, commit, vars)) };
  } catch (e) {
    return unchanged(`artifact: ${String((e as Error).message ?? e).slice(0, 200)}`);
  }
  const preps: Promise<number>[] = [];
  const prepNames: string[] = [];
  for (const t of specs)
    if (t.type === "pages" && t.build) {
      // one target's environments one after the other (they share the package's build output dir)
      prepNames.push(t.id);
      preps.push(
        (async () => {
          for (const e of c.envs.filter((e) => targetEnvs(c, t).includes(e.id))) {
            const rc = await d.prepare(c, t, e.id, envVars(c, e, vars));
            if (rc) return rc;
          }
          return 0;
        })(),
      );
    }
  const prepRc = await Promise.all(preps);
  const badPrep = prepNames.filter((_, i) => prepRc[i]);
  if (badPrep.length) return unchanged(`site build failed: ${badPrep.join(" ")}`);

  // 2. environments in order
  const deferred: string[] = [];
  const interactive = !d.env.KIT_JOB;
  for (const env of c.envs) {
    const ev = envVars(c, env, vars);
    const isLast = env.id === lastEnv.id;
    let mine = specs.filter((t) => targetEnvs(c, t).includes(env.id));
    // freeze: the target waits for the next release (its marker does not move)
    mine = mine.filter((t) => {
      if (!isLast || !t.freeze || !inFreeze(t.freeze, d.now())) return true;
      const lifted = interactive && t.freeze.override && d.out(fillVars(t.freeze.override, ev, true)).code === 0;
      if (lifted) {
        d.log(`release: ${t.id} freeze lifted by hand (${t.freeze.from} - ${t.freeze.to} ${t.freeze.tz})`);
        return true;
      }
      d.log(`release: ${t.id} deferred: release freeze ${t.freeze.from} - ${t.freeze.to} ${t.freeze.tz}`);
      if (isLast) deferred.push(t.id);
      return false;
    });
    if (env.ready && d.env.KIT_READY) d.touch(d.env.KIT_READY);
    if (!mine.length) continue;
    d.log(`release: ${env.id}: ${mine.map((t) => t.id).join(" ")}`);
    const state = d.readState(env.id);
    const envPrev: Record<string, string | null> = {};
    for (const t of mine) envPrev[t.id] = isLast ? (prev[t.id] ?? null) : await d.liveId(c, t, env.id, ev);
    const switched: string[] = [];
    const refused = new Set<string>();
    const failed = async (why: string, rc: number): Promise<RunOutcome> => {
      if (!isLast) return unchanged(`${env.id}: ${why}`);
      for (const t of lastSpecs) cur[t.id] = await d.liveId(c, t, lastEnv.id, lastVars);
      const v = failureVerdict(specs, switched, prev, cur);
      const note = {
        4: `failed before any production switch: ${why}`,
        5: `failed and restored: ${why}`,
        1: `PARTIAL: held: ${why}`,
      }[v.exit];
      d.log(`release: ${short(commit)} ${note} (exit ${rc})`);
      return result({
        exit: v.exit,
        state: v.state,
        targets: v.exit === 4 ? targets().filter((t) => t.previous) : targets(v.exit === 5 ? switched : []),
        note,
        deferred,
      });
    };
    // before hooks: each distinct filled command once per environment
    const ran = new Set<string>();
    for (const t of mine) {
      const h = t.type === "pages" ? null : hookFor(t.before, env.id); // a pages `before` runs on its publish copy
      if (!h) continue;
      const cmd = fillVars(h, hookVars(t, ev), false);
      if (ran.has(cmd)) continue;
      ran.add(cmd);
      const rc = await d.run(cmd, `${env.id}:${t.id}:before`, {});
      if (rc) return failed(`${t.id} before hook exit ${rc}`, rc);
    }
    for (const group of stages(mine)) {
      for (const t of group) switched.push(t.id);
      const rcs = await Promise.all(group.map((t) => d.deploy(c, t, env.id, ev)));
      for (const [i, t] of group.entries())
        if (rcs[i] === 4 && t.deferOnRefuse) {
          d.log(`release: ${env.id} ${t.id} refused the switch (still draining): deferred to the next release`);
          rcs[i] = 0;
          switched.splice(switched.indexOf(t.id), 1);
          if (isLast) deferred.push(t.id);
          refused.add(t.id);
        }
      const bad = group.filter((_, i) => rcs[i]);
      if (bad.length) {
        // a target of a side-by-side group that did not fail and is back on its old id counts as not switched
        return failed(`${bad.map((t) => t.id).join(" ")} exit ${rcs.find((r) => r) ?? 1}`, rcs.find((r) => r) ?? 1);
      }
      for (const t of group) {
        if (refused.has(t.id)) continue; // refused switch: nothing recorded
        const id = await d.liveId(c, t, env.id, ev);
        if (isLast) cur[t.id] = id;
        const before = state[t.id];
        state[t.id] = {
          commit,
          id,
          previous: envPrev[t.id] ?? before?.id ?? null,
          previousCommit: before?.commit || null,
          at: d.now().toISOString(),
        };
        d.writeState(env.id, state);
      }
    }
    for (const t of mine) {
      const h = hookFor(t.after, env.id);
      if (h) {
        const rc = await d.run(fillVars(h, hookVars(t, ev)), `${env.id}:${t.id}:after`, {});
        if (rc) d.log(`release: ${t.id} after hook exit ${rc} (the release is live; warning only)`);
      }
    }
    for (const v of env.verify ?? []) {
      if (v.targets && !mine.some((t) => v.targets?.includes(t.id))) continue;
      const why = await verifyOne(v, ev, d);
      if (why) return failed(`verify ${v.url}: ${why}`, 1);
      d.log(`release: ${env.id} verified ${fillVars(v.url, ev)}`);
    }
    if (env.check) {
      const rc = await d.run(fillVars(env.check, ev), `${env.id}:check`, {});
      if (rc) return failed(`check exit ${rc}`, rc);
    }
    if (env.after) {
      const rc = await d.run(fillVars(env.after, ev), `${env.id}:after`, {});
      if (rc) d.log(`release: ${env.id} after exit ${rc} (warning only)`);
    }
  }
  const moved = lastSpecs.filter((t) => !deferred.includes(t.id));
  if (!moved.length)
    return result({
      exit: 4,
      state: "unchanged",
      targets: targets().filter((t) => t.previous),
      note: `deferred: ${deferred.join(" ")}`,
      deferred,
    });
  d.log(
    `release: ${short(commit)} live (${moved.map((t) => t.id).join(" ")})${deferred.length ? `; deferred ${deferred.join(" ")}` : ""}`,
  );
  return result({
    exit: 0,
    state: "live",
    targets: targets().filter((t) => !deferred.includes(t.id)),
    ...(deferred.length ? { note: `deferred by freeze: ${deferred.join(" ")}` } : {}),
    deferred,
  });
}

/** Placeholders of a target's hooks: the environment's plus its filled `dir` and `site`. */
const hookVars = (t: TargetSpec, ev: Record<string, string>): Record<string, string> => ({
  ...ev,
  ...(t.dir ? { dir: fillVars(t.dir, ev) } : {}),
  ...(t.site ? { site: fillVars(t.site, ev) } : {}),
});

async function verifyOne(v: VerifySpec, vars: Record<string, string>, d: Deps): Promise<string | null> {
  let why: string | null = "not tried";
  const tries = v.tries ?? 8;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await d.fetch(fillVars(v.url, vars), {
        method: v.method ?? "GET",
        redirect: v.status ? "manual" : "follow",
      });
      why = verifyMatches(v, r.status, r.body, r.headers, vars);
    } catch (e) {
      why = String(e).slice(0, 120);
    }
    if (!why) return null;
    if (i < tries - 1) await d.sleep(2000);
  }
  return why;
}

/** Tier A `release.rollback`: every target of the last environment back to the id its last release replaced. */
export async function rollback(c: ReleaseConfig, d: Deps): Promise<number> {
  const env = c.envs[c.envs.length - 1] as EnvSpec;
  const state = d.readState(env.id);
  const ev = envVars(c, env, baseVars(c, "", ""));
  let rc = 0;
  let any = false;
  for (const t of c.targets) {
    const s = state[t.id];
    if (!s?.previous) continue;
    any = true;
    const live = await d.liveId(c, t, env.id, ev);
    if (live === s.previous) {
      d.log(`rollback: ${t.id} already on ${short(s.previous)}`);
      continue;
    }
    d.log(`rollback: ${t.id} ${short(live)} -> ${short(s.previous)}`);
    const r = await d.restore(c, t, env.id, s.previous, ev);
    if (r) rc = 1;
    else
      d.writeState(env.id, {
        ...d.readState(env.id),
        // back on the previous id: its commit is the marker again (unknown = the next release selects it)
        [t.id]: {
          commit: s.previousCommit ?? "",
          id: s.previous,
          previous: null,
          previousCommit: null,
          at: d.now().toISOString(),
        },
      });
  }
  if (!any) {
    d.log(`rollback: no previous release recorded in ${c.state}/${env.id}.json`);
    return 1;
  }
  d.log(`rollback: done (exit ${rc})`);
  return rc;
}

/** Tier A `release.rollbackCheck`: what is live now (the next release's rollback point) can be restored. */
export async function rollbackCheck(c: ReleaseConfig, d: Deps): Promise<number> {
  const env = c.envs[c.envs.length - 1] as EnvSpec;
  const ev = envVars(c, env, baseVars(c, "", ""));
  const ok: string[] = [];
  for (const t of c.targets) {
    if (!targetEnvs(c, t).includes(env.id)) continue;
    const live = await d.liveId(c, t, env.id, ev);
    if (!live) {
      d.log(`rollback check: ${t.id}: live id unknown`);
      return 1;
    }
    if (!(await d.restorable(c, t, env.id, live, ev))) {
      d.log(`rollback check: ${t.id} ${short(live)} not restorable`);
      return 1;
    }
    ok.push(`${t.id} ${short(live)}`);
  }
  d.log(`rollback check: restorable: ${ok.join(", ")}`);
  return 0;
}
