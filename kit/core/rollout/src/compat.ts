/**
 * Compat replay (standard `deploy.md` rule 19: installed clients outlive any rollback). Recorded requests of every
 * shipped client version are replayed against a candidate server (and, when given, the previous one) and each answer
 * is checked against what that client needs. A product keeps them in `compat/`:
 *
 *   compat/compat.json                      { "targets": [{ "name": "candidate", "serve": "<cmd>", "url": "<base>",
 *                                              "ready": "/healthz", "readyS": 60 }] }
 *   compat/clients/<client>@<version>/*.json one request each:
 *     { "name": "...", "method": "POST", "path": "/v1/x", "headers": {..}, "json": {..} | "body": "..",
 *       "expect": { "status": 200 | [200, 201], "json": { "a.b": "value" }, "keys": ["id", "items.0.name"] } }
 *
 * `serve` starts the server (stopped after the replay); without it `url` must already answer.
 *
 * The previous server (the one live now: it serves everyone again after a rollback) is a target with `previous`:
 *
 *   { "name": "previous", "previous": { "live": "https://api.example.com/health", "field": "release" },
 *     "serve": "<same command as the candidate, other port>", "url": "http://127.0.0.1:<port>" }
 *
 * Its commit comes from the release record, in this order: `$KIT_COMPAT_PREVIOUS` (a sha or ref, set by hand), the
 * output of `previous.command`, else the JSON field `previous.field` (default `release`, `<name>@<sha>` or a sha) of
 * `previous.live`. That commit's tree is taken from this checkout when it has the commit, else shallow-fetched from
 * `previous.repo` (default: this checkout's `origin`) into a temp dir, and `serve` runs there. A commit that cannot be
 * resolved or fetched fails the target: the current tree never stands in for the previous server.
 *
 * The gate runs
 * `bun kit/core/rollout/compat-replay.ts compat/compat.json` as step `kit:compat-replay` of `gate full` when
 * `compat/compat.json` exists. Header values may name an environment variable as `$NAME` (never a literal secret).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface CompatTarget {
  name: string;
  serve?: string;
  /** The previous (live) server: `serve` runs in that commit's tree (see the header). */
  previous?: PreviousSpec;
  url: string;
  ready?: string;
  readyS?: number;
}
export interface PreviousSpec {
  /** URL answering JSON with the live release (`<name>@<sha>` or a sha) in `field`. */
  live?: string;
  /** JSON field of `live` (dotted path, default `release`). */
  field?: string;
  /** Command printing the live sha (a release record); wins over `live`. */
  command?: string;
  /** Git remote to shallow-fetch the commit from when this checkout lacks it (default: `origin`). */
  repo?: string;
}
export interface CompatRequest {
  name?: string;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  json?: unknown;
  body?: string;
  expect: { status: number | number[]; json?: Record<string, unknown>; keys?: string[] };
}
export interface Recorded {
  client: string;
  file: string;
  request: CompatRequest;
}
export interface Failure {
  target: string;
  client: string;
  file: string;
  why: string;
}

/** Every recorded request under `<dir>/clients/<client>@<version>/`, sorted; malformed files are failures. */
export function loadRecorded(dir: string): { recorded: Recorded[]; bad: Failure[] } {
  const root = join(dir, "clients");
  const recorded: Recorded[] = [];
  const bad: Failure[] = [];
  if (!existsSync(root)) return { recorded, bad };
  for (const client of readdirSync(root).sort()) {
    if (!/^[A-Za-z0-9._-]+@[A-Za-z0-9._+-]+$/.test(client)) {
      bad.push({ target: "-", client, file: "", why: "client folder must be <client>@<version>" });
      continue;
    }
    for (const file of readdirSync(join(root, client))
      .filter((f) => f.endsWith(".json"))
      .sort()) {
      try {
        const request = JSON.parse(readFileSync(join(root, client, file), "utf8")) as CompatRequest;
        if (typeof request.path !== "string" || !request.path.startsWith("/") || request.expect?.status === undefined)
          throw new Error("needs path (starting with /) and expect.status");
        recorded.push({ client, file, request });
      } catch (e) {
        bad.push({ target: "-", client, file, why: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  return { recorded, bad };
}

/** Value at a dotted path (`items.0.name`). */
export function pick(value: unknown, path: string): unknown {
  let cur: unknown = value;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Why the answer does not serve the recorded client, or "" when it does. */
export function check(expect: CompatRequest["expect"], status: number, text: string): string {
  const want = [expect.status].flat();
  if (!want.includes(status)) return `status ${status}, client needs ${want.join(" or ")}`;
  if (!expect.json && !expect.keys?.length) return "";
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return "answer is not JSON";
  }
  for (const key of expect.keys ?? []) if (pick(body, key) === undefined) return `answer lacks ${key}`;
  for (const [key, value] of Object.entries(expect.json ?? {}))
    if (JSON.stringify(pick(body, key)) !== JSON.stringify(value))
      return `${key} is ${JSON.stringify(pick(body, key))}, client needs ${JSON.stringify(value)}`;
  return "";
}

const fillEnv = (v: string, env: Record<string, string | undefined>) =>
  v.replace(/\$([A-Z_][A-Z0-9_]*)/g, (_, name: string) => env[name] ?? "");

/** Replay every recorded request against one running server. */
export async function replay(
  target: CompatTarget,
  recorded: Recorded[],
  env: Record<string, string | undefined> = process.env,
): Promise<Failure[]> {
  const failures: Failure[] = [];
  const base = target.url.replace(/\/+$/, "");
  for (const r of recorded) {
    const q = r.request;
    const headers = Object.fromEntries(Object.entries(q.headers ?? {}).map(([k, v]) => [k, fillEnv(v, env)]));
    if (q.json !== undefined) headers["content-type"] ??= "application/json";
    try {
      const res = await fetch(`${base}${q.path}`, {
        method: q.method ?? (q.json !== undefined || q.body !== undefined ? "POST" : "GET"),
        headers,
        body: q.json !== undefined ? JSON.stringify(q.json) : q.body,
        signal: AbortSignal.timeout(20_000),
      });
      const why = check(q.expect, res.status, await res.text());
      if (why) failures.push({ target: target.name, client: r.client, file: r.file, why });
    } catch (e) {
      failures.push({ target: target.name, client: r.client, file: r.file, why: `no answer: ${(e as Error).message}` });
    }
  }
  return failures;
}

/** Start `serve` (if any), wait until `ready` answers below 500, run `body`, stop the server. */
export async function withServer<T>(target: CompatTarget, cwd: string, body: () => Promise<T>): Promise<T> {
  const child = target.serve
    ? spawn("/bin/sh", ["-c", target.serve], { cwd, stdio: ["ignore", "ignore", "inherit"], detached: true })
    : null;
  const exited = child ? new Promise<void>((done) => child.on("exit", () => done())) : Promise.resolve();
  /** The whole process group (a `serve` script's own children too), then wait for it, SIGKILL after 5 s. */
  const stop = async () => {
    if (!child?.pid || child.exitCode !== null) return;
    const group = (signal: NodeJS.Signals) => {
      try {
        process.kill(-(child.pid as number), signal);
      } catch {}
    };
    group("SIGTERM");
    if ((await Promise.race([exited.then(() => true), Bun.sleep(5000).then(() => false)])) === false) group("SIGKILL");
  };
  try {
    const url = `${target.url.replace(/\/+$/, "")}${target.ready ?? "/"}`;
    const end = Date.now() + (target.readyS ?? 60) * 1000;
    for (;;) {
      const status = await fetch(url, { signal: AbortSignal.timeout(5000) }).then(
        (r) => r.status,
        () => 0,
      );
      if (status > 0 && status < 500) break;
      if (child && child.exitCode !== null) throw new Error(`${target.name}: serve exited (${child.exitCode})`);
      if (Date.now() > end) throw new Error(`${target.name}: ${url} never answered (serve: ${target.serve ?? "none"})`);
      await Bun.sleep(250);
    }
    const out = await body();
    // a server that died answered nothing: whatever answered was another (stale) process on that port
    if (child && child.exitCode !== null)
      throw new Error(`${target.name}: the server started by serve exited (${child.exitCode}) before the replay ended`);
    return out;
  } finally {
    await stop();
  }
}

type Git = (args: string[], cwd: string) => { code: number; out: string; err: string };
const git: Git = (args, cwd) => {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 300_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.error?.message ?? "").trim() };
};

/** The commit in a release value: `<name>@<sha>`, `<sha>` or a ref given by hand (`$KIT_COMPAT_PREVIOUS`). Pure. */
export function releaseSha(value: unknown): string {
  if (typeof value !== "string") return "";
  const m = value.trim().match(/(?:^|@)([0-9a-f]{7,40})$/i);
  return m?.[1]?.toLowerCase() ?? "";
}

/** The previous server's commit (sha or, from `$KIT_COMPAT_PREVIOUS`, a ref) and where it came from; throws. */
export async function resolvePrevious(
  spec: PreviousSpec,
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): Promise<{ rev: string; from: string }> {
  const given = env.KIT_COMPAT_PREVIOUS?.trim();
  if (given) return { rev: given, from: "$KIT_COMPAT_PREVIOUS" };
  if (spec.command) {
    const r = spawnSync("/bin/sh", ["-c", spec.command], { cwd, encoding: "utf8", timeout: 60_000 });
    const sha = releaseSha((r.stdout ?? "").trim().split("\n").pop());
    if (r.status !== 0 || !sha)
      throw new Error(`previous.command printed no sha (exit ${r.status}): ${(r.stderr ?? "").trim().slice(0, 200)}`);
    return { rev: sha, from: `previous.command` };
  }
  if (spec.live) {
    const field = spec.field ?? "release";
    let value: unknown;
    try {
      const res = await fetch(spec.live, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`status ${res.status}`);
      value = pick(await res.json(), field);
    } catch (e) {
      throw new Error(`live release unreadable at ${spec.live}: ${(e as Error).message}`);
    }
    const sha = releaseSha(value);
    if (!sha) throw new Error(`${spec.live} ${field} = ${JSON.stringify(value)}: no commit in it`);
    return { rev: sha, from: spec.live };
  }
  throw new Error("previous needs live, command or $KIT_COMPAT_PREVIOUS");
}

/**
 * That commit's tree in a new temp dir: from this checkout when it has the commit, else shallow-fetched from the
 * remote (a short sha is first resolved against the remote's branches, commits only). Throws when unavailable.
 */
export function previousTree(
  rev: string,
  cwd: string,
  repo: string | undefined,
  run: Git = git,
): { dir: string; sha: string; how: string } {
  const dir = mkdtempSync(join(tmpdir(), "kit-compat-previous-"));
  try {
    const local = run(["rev-parse", "-q", "--verify", `${rev}^{commit}`], cwd);
    let src = cwd;
    let sha = local.code === 0 ? local.out : "";
    let how = "this checkout";
    if (!sha) {
      const origin = run(["remote", "get-url", "origin"], cwd);
      const remote = repo ?? (origin.code === 0 ? origin.out : "");
      if (!remote)
        throw new Error(`${rev} is not in this checkout and there is no repo to fetch it from (previous.repo)`);
      src = join(dir, ".git-previous");
      mkdirSync(src);
      if (run(["init", "-q", "--bare"], src).code !== 0) throw new Error("git init failed");
      if (!/^[0-9a-f]{40}$/.test(rev)) {
        const f = run(
          ["fetch", "-q", "--filter=tree:0", remote, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"],
          src,
        );
        if (f.code !== 0) throw new Error(`fetching ${remote} failed: ${f.err.slice(0, 200)}`);
      }
      const full = /^[0-9a-f]{40}$/.test(rev) ? rev : run(["rev-parse", "-q", "--verify", `${rev}^{commit}`], src).out;
      if (!full) throw new Error(`${rev} is not a commit of ${remote}`);
      const f = run(["fetch", "-q", "--depth", "1", remote, full], src);
      if (f.code !== 0) throw new Error(`shallow fetch of ${full} from ${remote} failed: ${f.err.slice(0, 200)}`);
      sha = full;
      how = `fetched from ${remote}`;
    }
    const a = spawnSync("/bin/sh", ["-c", `git archive ${sha} | tar -x -C "$0"`, dir], { cwd: src, encoding: "utf8" });
    if (a.status !== 0) throw new Error(`git archive ${sha} failed: ${(a.stderr ?? "").trim().slice(0, 200)}`);
    rmSync(join(dir, ".git-previous"), { recursive: true, force: true });
    return { dir, sha, how };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/** The whole step: every target of `compat.json`, every recorded client. */
export async function runCompat(
  configFile: string,
): Promise<{ clients: string[]; requests: number; failures: Failure[] }> {
  const dir = dirname(configFile);
  const config = JSON.parse(readFileSync(configFile, "utf8")) as { targets?: CompatTarget[] };
  const { recorded, bad } = loadRecorded(dir);
  const failures = [...bad];
  if (!config.targets?.length) failures.push({ target: "-", client: "-", file: configFile, why: "no targets" });
  if (!recorded.length) failures.push({ target: "-", client: "-", file: dir, why: "no recorded requests" });
  for (const target of config.targets ?? []) {
    let tree: { dir: string; sha: string; how: string } | undefined;
    try {
      if (target.previous) {
        const { rev, from } = await resolvePrevious(target.previous, process.cwd());
        tree = previousTree(rev, process.cwd(), target.previous.repo);
        console.error(`compat ${target.name}: ${tree.sha.slice(0, 12)} (release from ${from}; tree ${tree.how})`);
      }
      const t = target;
      failures.push(...(await withServer(t, tree?.dir ?? process.cwd(), () => replay(t, recorded))));
    } catch (e) {
      failures.push({ target: target.name, client: "-", file: "", why: (e as Error).message });
    } finally {
      if (tree) rmSync(tree.dir, { recursive: true, force: true });
    }
  }
  return { clients: [...new Set(recorded.map((r) => r.client))], requests: recorded.length, failures };
}
