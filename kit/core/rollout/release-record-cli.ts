#!/usr/bin/env bun
/**
 * What a release records after its deploys (best effort, never fails the release): the generic glue every product
 * repeated in its own release script.
 *
 *   bun kit/core/rollout/release-record-cli.ts --project <p> --release <p@sha> --to <sha> [--from <sha>]
 *     [--repo <dir, default .>] [--fix-prefix <PREFIX>] [--actor <name>] [--note <text>] [--commits-env <file>]
 *     [--hub-repo <dir>] [--key <idempotency key>] [--summary <text>] [--no-commits] [--no-fixes] [--no-hub] [--dry-run]
 *   bun kit/core/rollout/release-record-cli.ts --check (--project <p> ... | --fleet <fleet.json>)
 *
 * Watch token (steps 1 and 2): the product's own release token from the host's secret store. The host setting
 * `KIT_WATCH_RELEASE_TOKEN_CMD` (environment, else /etc/kit/host.env) is the store's read command with `{project}`,
 * e.g. `<store> get {project} prod WATCH_RELEASE_TOKEN`; its stdout is the token (a write token of that one project),
 * given to the watch calls as WATCH_TOKEN and never printed. Without the setting or a value: --commits-env (legacy), else
 * the caller's environment. Why: the inherited WATCH_TOKEN of a product's runner env is a read token (403 on set-commits).
 * --check: per project, resolve the token and prove Watch accepts it for set-commits without recording anything (a
 * POST to the release-commits route with a body Watch refuses after the auth check: 400 = ok, 401/403 = not). One JSON
 * line; exit 1 when a project cannot record.
 *
 * 1. Watch suspect commits: `watch releases set-commits -p <p> --release <r> --auto --range <from>..<to> --repo-path
 *    <repo> --blame --json` (no --from: the 20 commits before <to>; a shallow clone is unshallowed first; the variables
 *    of --commits-env, e.g. a project ci token, apply to this call only).
 * 2. Watch fix tracking: every `Fixes|Fixed|Fix|Closes|Resolves <PREFIX>-<n>` (any case, a trailing colon, comma lists)
 *    in the commits of <from>..<to> (no --from: the last 50) is marked released in <r> (`watch work <id> --state
 *    released`; an issue another actor owns is taken over with --force; one nobody claimed stays `untracked`) and
 *    resolved in <r>. Without --fix-prefix: skipped.
 * 3. Hub record: `kit-record <p> --job release --release <r> [--fixes-from <from>..<to>] --key <key> --summary <s>`
 *    (commits missing in --hub-repo are fetched there first, refs only).
 * Stdout: one JSON line {commits, fixes, hub}; progress on stderr. Exit 0 (also when a step failed: the JSON says so),
 * 2 usage. Commands: WATCH_CLI (default `watch`), KIT_RECORD (default `kit-record`).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { assertPin } from "../gates/src/pin.ts";

export const FIX_WORDS = /^(fix|fixes|fixed|closes|resolves)$/;

/** Issue ids a commit message fixes, in order: `Fixes P-1, P-2` -> [P-1, P-2]; `refs P-3` -> []. Pure. */
export function fixIds(message: string, prefix: string): string[] {
  const id = new RegExp(`^${prefix.toUpperCase().replace(/[^A-Z0-9_]/g, "\\$&")}-[0-9]+$`);
  const out: string[] = [];
  for (const line of message.split("\n")) {
    let on = false;
    for (const t of line.split(/[^A-Za-z0-9_:-]+/).filter(Boolean)) {
      const w = t.toLowerCase().replace(/:$/, "");
      const x = t.toUpperCase().replace(/:$/, "");
      if (FIX_WORDS.test(w)) on = true;
      else if (on && id.test(x)) out.push(x);
      else on = false;
    }
  }
  return out;
}

/** KEY=value lines of an env file (comments, `export `, quotes). Pure. */
export function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const m = raw.trim().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m?.[1]) continue;
    let v = (m[2] ?? "").trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    env[m[1]] = v;
  }
  return env;
}

type Run = { code: number; out: string; err: string };
const exec = (cmd: string[], o: { cwd?: string; env?: Record<string, string>; timeoutS?: number } = {}): Run => {
  const r = spawnSync(cmd[0] ?? "false", cmd.slice(1), {
    cwd: o.cwd,
    env: { ...process.env, ...(o.env ?? {}) },
    encoding: "utf8",
    timeout: (o.timeoutS ?? 60) * 1000,
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};
const say = (line: string) => console.error(`release-record: ${line}`);

export interface Options {
  project: string;
  release: string;
  to: string;
  from?: string;
  repo: string;
  fixPrefix?: string;
  actor: string;
  note?: string;
  commitsEnv?: string;
  hubRepo?: string;
  key?: string;
  summary?: string;
  commits: boolean;
  fixes: boolean;
  hub: boolean;
  dry: boolean;
}

export interface CheckOptions {
  check: true;
  projects: string[];
}

/** `--check (--project p ... | --fleet file)`: the Watch projects of the fleet file (`services.watch`, else `id`). */
export function parseCheckArgs(argv: string[], read = (f: string) => readFileSync(f, "utf8")): CheckOptions | string {
  const projects: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--check") continue;
    if (a === "--project" && i + 1 < argv.length) projects.push(argv[++i] as string);
    else if (a === "--fleet" && i + 1 < argv.length) {
      const f = argv[++i] as string;
      let fleet: { products?: { id?: string; services?: { watch?: string } }[] };
      try {
        fleet = JSON.parse(read(f));
      } catch {
        return `--fleet ${f}: not a readable JSON file`;
      }
      for (const p of fleet.products ?? []) {
        const w = p.services?.watch || p.id;
        if (w) projects.push(w);
      }
    } else return `unknown or incomplete argument ${a}`;
  }
  if (!projects.length) return "--check needs --project <p> or --fleet <fleet.json>";
  return { check: true, projects: [...new Set(projects)] };
}

/** a host setting: the environment, else the KEY=value line of the host file (KIT_HOST_ENV, /etc/kit/host.env) */
export function hostSetting(key: string, env: Record<string, string | undefined> = process.env): string {
  if (env[key] !== undefined) return (env[key] ?? "").trim();
  const file = env.KIT_HOST_ENV ?? "/etc/kit/host.env";
  try {
    return (parseEnv(readFileSync(file, "utf8"))[key] ?? "").trim();
  } catch {
    return "";
  }
}

/** argv of the store read command for a project: whitespace-split template, `{project}` replaced. Pure. */
export function tokenCommand(template: string, project: string): string[] {
  return template
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.replaceAll("{project}", project));
}

export type TokenSource = { token: string; from: "store" | "commits-env" | "env"; problem?: string };

/**
 * The Watch token a release of `project` records with (never printed): the store command's stdout, else the
 * --commits-env file's WATCH_TOKEN, else the caller's environment. `problem` says why the store gave nothing.
 */
export function releaseToken(project: string, commitsEnv?: string, env = process.env): TokenSource {
  const template = hostSetting("KIT_WATCH_RELEASE_TOKEN_CMD", env);
  let problem: string | undefined;
  if (template) {
    const r = exec(tokenCommand(template, project), { timeoutS: 30 });
    const token = r.code === 0 ? (r.out.split("\n").pop()?.trim() ?? "") : "";
    if (token && !/\s/.test(token)) return { token, from: "store" };
    problem = r.code === 0 ? "the store has no release token for this project" : `store read failed (rc ${r.code})`;
  } else problem = "KIT_WATCH_RELEASE_TOKEN_CMD is not set";
  if (commitsEnv && existsSync(commitsEnv)) {
    const t = parseEnv(readFileSync(commitsEnv, "utf8")).WATCH_TOKEN ?? "";
    if (t) return { token: t, from: "commits-env", problem };
  }
  return { token: env.WATCH_TOKEN ?? "", from: "env", problem };
}

/** WATCH_URL as the watch CLI finds it: environment, ~/.config/watch/env, /etc/watch-client.env */
export function watchUrl(env = process.env): string {
  if (env.WATCH_URL) return env.WATCH_URL.replace(/\/+$/, "");
  for (const f of [join(homedir(), ".config/watch/env"), "/etc/watch-client.env"])
    try {
      const u = parseEnv(readFileSync(f, "utf8")).WATCH_URL;
      if (u) return u.replace(/\/+$/, "");
    } catch {}
  return "";
}

/** does Watch let this token record commits of `project`? Nothing is stored: the body is refused after the auth check. */
export async function canRecord(
  base: string,
  project: string,
  token: string,
): Promise<{ ok: boolean; status: number; why: string }> {
  if (!base) return { ok: false, status: 0, why: "no WATCH_URL" };
  if (!token) return { ok: false, status: 0, why: "no token" };
  try {
    const r = await fetch(
      `${base}/v1/projects/${encodeURIComponent(project)}/releases/${encodeURIComponent("kit-release-record-check")}/commits`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "kit-release-record",
        },
        body: "[]",
        signal: AbortSignal.timeout(30_000),
      },
    );
    const text = (await r.text()).slice(0, 200);
    if (r.status === 400 && text.includes("JSON object")) return { ok: true, status: 400, why: "accepted" };
    return { ok: false, status: r.status, why: text.replace(/\s+/g, " ") };
  } catch (e) {
    return { ok: false, status: 0, why: (e as Error).name };
  }
}

export async function check(o: CheckOptions, env = process.env) {
  const base = watchUrl(env);
  const rows = [];
  for (const project of o.projects) {
    const t = releaseToken(project, undefined, { ...env, WATCH_TOKEN: "" });
    const r = t.token
      ? await canRecord(base, project, t.token)
      : { ok: false, status: 0, why: t.problem ?? "no token" };
    say(
      `${r.ok ? "ok" : "FAIL"} ${project}: token from ${t.token ? t.from : "nowhere"}, watch ${r.status || "-"} ${r.why}`,
    );
    rows.push({ project, ok: r.ok, token: t.token ? t.from : null, status: r.status, why: r.ok ? undefined : r.why });
  }
  return { ok: rows.every((r) => r.ok), projects: rows };
}

export function parseArgs(argv: string[]): Options | string {
  const o: Partial<Options> & Record<string, unknown> = {
    repo: ".",
    actor: "release",
    commits: true,
    fixes: true,
    hub: true,
    dry: false,
  };
  const keys: Record<string, keyof Options> = {
    "--project": "project",
    "--release": "release",
    "--to": "to",
    "--from": "from",
    "--repo": "repo",
    "--fix-prefix": "fixPrefix",
    "--actor": "actor",
    "--note": "note",
    "--commits-env": "commitsEnv",
    "--hub-repo": "hubRepo",
    "--key": "key",
    "--summary": "summary",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    const k = keys[a];
    if (a === "--no-commits") o.commits = false;
    else if (a === "--no-fixes") o.fixes = false;
    else if (a === "--no-hub") o.hub = false;
    else if (a === "--dry-run") o.dry = true;
    else if (k && i + 1 < argv.length) (o as Record<string, unknown>)[k] = argv[++i];
    else return `unknown or incomplete argument ${a}`;
  }
  if (!o.project || !o.release || !o.to) return "--project, --release and --to are required";
  if (o.from === "") delete o.from;
  return o as Options;
}

const git = (o: Options, ...a: string[]) => exec(["git", ...a], { cwd: o.repo });

let resolved: TokenSource | undefined;
/** WATCH_TOKEN for the watch calls of this release: the project's store token when there is one (said once, no value) */
function watchEnv(o: Options): Record<string, string> {
  if (!resolved) {
    resolved = releaseToken(o.project, o.commitsEnv);
    say(
      resolved.from === "store"
        ? `watch token: ${o.project} release token from the store`
        : `watch token: ${resolved.from === "commits-env" ? "--commits-env" : "caller environment"} (${resolved.problem})`,
    );
  }
  return resolved.from === "store" ? { WATCH_TOKEN: resolved.token } : {};
}

function commits(o: Options) {
  const w = process.env.WATCH_CLI ?? "watch";
  if (git(o, "rev-parse", "--is-shallow-repository").out === "true" && !o.dry)
    exec(["git", "fetch", "-q", "--unshallow", "origin"], { cwd: o.repo, timeoutS: 300 });
  let base = o.from;
  if (!base) {
    base = git(o, "rev-list", "--max-count=1", "--skip=20", o.to).out;
    if (!base) base = git(o, "rev-list", "--max-parents=0", o.to).out.split("\n").pop() ?? "";
  }
  const args = [
    "releases",
    "set-commits",
    "-p",
    o.project,
    "--release",
    o.release,
    "--auto",
    "--range",
    `${base}..${o.to}`,
    "--repo-path",
    o.repo,
    "--blame",
    "--json",
  ];
  if (o.dry) {
    say(`dry-run: would run ${w} ${args.join(" ")}`);
    return { ok: true, dry: true, range: `${base}..${o.to}` };
  }
  const env = {
    ...(o.commitsEnv && existsSync(o.commitsEnv) ? parseEnv(readFileSync(o.commitsEnv, "utf8")) : {}),
    ...watchEnv(o),
  };
  const r = exec([w, ...args], { cwd: o.repo, env, timeoutS: 900 });
  let n: unknown = "?",
    b: unknown = "?";
  try {
    const j = JSON.parse(r.out.split("\n").pop() ?? "{}");
    n = j.commits ?? "?";
    b = j.blame_files ?? "?";
  } catch {}
  say(
    r.code === 0
      ? `set-commits ok for ${o.release} (${base.slice(0, 12)}..${o.to.slice(0, 12)}: ${n} commit(s), ${b} blame file(s))`
      : `set-commits failed for ${o.release} (rc ${r.code}): ${(r.err || r.out).split("\n").slice(-3).join(" ").slice(0, 400)}`,
  );
  return { ok: r.code === 0, rc: r.code, commits: n, blame_files: b, range: `${base}..${o.to}` };
}

function fixes(o: Options) {
  const w = process.env.WATCH_CLI ?? "watch";
  const range = o.from ? [`${o.from}..${o.to}`] : ["-50", o.to];
  const seen = new Set<string>();
  const found: { id: string; commit: string }[] = [];
  for (const sha of git(o, "rev-list", "--reverse", ...range)
    .out.split("\n")
    .filter(Boolean))
    for (const id of fixIds(git(o, "log", "-1", "--format=%B", sha).out, o.fixPrefix as string))
      if (!seen.has(id)) {
        seen.add(id);
        found.push({ id, commit: sha });
      }
  if (!found.length) say(`no Fixes ${o.fixPrefix}-<n> in ${range.join(" ")}`);
  return found.map(({ id, commit }) => {
    if (o.dry) {
      say(`dry-run: would mark ${id} released in ${o.release} (commit ${commit.slice(0, 12)}) + resolve`);
      return { id, commit, work: "dry", resolve: "dry" };
    }
    const args = [
      "work",
      id,
      "--state",
      "released",
      "--release",
      o.release,
      "--actor",
      o.actor,
      "--commit",
      commit,
      "--note",
      o.note ?? `${o.actor}: shipped in ${commit.slice(0, 12)} (range ${range.join(" ")})`,
    ];
    const env = watchEnv(o);
    let r = exec([w, ...args], { env, timeoutS: 30 });
    let work = r.code === 0 ? "ok" : "failed";
    const said = `${r.out}\n${r.err}`;
    if (work === "failed" && said.includes("is owned by")) {
      r = exec([w, ...args, "--force"], { env, timeoutS: 30 });
      work = r.code === 0 ? "forced" : "failed";
    } else if (work === "failed" && said.includes("cannot go from none")) work = "untracked";
    const resolve =
      exec([w, "resolve", id, "--in-release", o.release, "--note", o.note ?? o.actor], { env, timeoutS: 30 }).code === 0
        ? "ok"
        : "failed";
    say(`${id} released in ${o.release} (commit ${commit.slice(0, 12)}; work ${work}, resolve ${resolve})`);
    return { id, commit, work, resolve };
  });
}

function hub(o: Options) {
  const k = process.env.KIT_RECORD ?? "kit-record";
  const args = [o.project, "--job", "release", "--release", o.release];
  if (o.from) args.push("--fixes-from", `${o.from}..${o.to}`);
  args.push("--key", o.key ?? `release:${o.release}`, "--summary", o.summary ?? `released ${o.release}`);
  if (o.dry) {
    say(`dry-run: would run ${k} ${args.join(" ")}`);
    return { ok: true, dry: true };
  }
  if (o.hubRepo)
    for (const x of [o.from, o.to].filter(Boolean) as string[])
      if (exec(["git", "cat-file", "-e", `${x}^{commit}`], { cwd: o.hubRepo }).code !== 0) {
        exec(["git", "fetch", "-q", "origin"], { cwd: o.hubRepo, timeoutS: 120 });
        break;
      }
  const r = exec([k, ...args], { timeoutS: 300 });
  const line = (r.out || r.err).split("\n").pop()?.slice(0, 300) ?? "";
  say(
    r.code === 0
      ? `hub: ${o.release} recorded (${line})`
      : `hub: WARNING: recording ${o.release} failed (rc ${r.code}): ${line}`,
  );
  return { ok: r.code === 0, rc: r.code, line };
}

if (import.meta.main) {
  assertPin(import.meta.dir);
  if (process.argv.includes("--check")) {
    const c = parseCheckArgs(process.argv.slice(2));
    if (typeof c === "string") {
      console.error(`release-record: ${c}`);
      process.exit(2);
    }
    const out = await check(c);
    console.log(JSON.stringify(out));
    process.exit(out.ok ? 0 : 1);
  }
  const o = parseArgs(process.argv.slice(2));
  if (typeof o === "string") {
    console.error(`release-record: ${o}`);
    process.exit(2);
  }
  const out = {
    commits: o.commits ? commits(o) : null,
    fixes: o.fixes && o.fixPrefix ? fixes(o) : [],
    hub: o.hub ? hub(o) : null,
  };
  console.log(JSON.stringify(out));
  process.exit(0);
}
