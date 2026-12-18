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
 * `serve` starts the server (stopped after the replay); without it `url` must already answer. The gate runs
 * `bun kit/core/rollout/compat-replay.ts compat/compat.json` as step `kit:compat-replay` of `gate full` when
 * `compat/compat.json` exists. Header values may name an environment variable as `$NAME` (never a literal secret).
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface CompatTarget {
  name: string;
  serve?: string;
  url: string;
  ready?: string;
  readyS?: number;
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
    try {
      failures.push(...(await withServer(target, process.cwd(), () => replay(target, recorded))));
    } catch (e) {
      failures.push({ target: target.name, client: "-", file: "", why: (e as Error).message });
    }
  }
  return { clients: [...new Set(recorded.map((r) => r.client))], requests: recorded.length, failures };
}
