/**
 * Shared parts of `kit tools` (commands/tools.ts): what a tool installer may touch on this machine (`ToolDeps`,
 * injected so tests run against fake binaries and a fake download), finding binaries, a minimal MCP stdio client
 * and the MCP registration for the agents the kit knows (Claude Code, Codex). No tool names here: those live in
 * the catalogue (tools/catalog.ts).
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";

export interface RunResult {
  code: number;
  out: string;
}
export interface RunOptions {
  input?: string;
  timeoutMs?: number;
  cwd?: string;
  /** Show the child's output to the person running the command (never with --json). */
  inherit?: boolean;
  /** Variables only this child gets (e.g. one tool's licence key), on top of the stripped environment. */
  env?: Record<string, string>;
}

export interface ToolDeps {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  home: string;
  /** The repo a project-scoped MCP registration goes to. */
  cwd: string;
  /** Where macOS apps are installed (/Applications). */
  appsDir: string;
  run(argv: string[], options?: RunOptions): Promise<RunResult>;
  fetch(url: string, init?: RequestInit): Promise<Response>;
  /** A new private temp directory; the caller removes it. */
  tmp(): string;
  /** All of stdin (`--key-stdin`). */
  readStdin(): Promise<string>;
}

export type StepStatus = "done" | "skipped" | "failed" | "human";
export interface Step {
  id: string;
  status: StepStatus;
  detail: string;
}
export type CheckStatus = "pass" | "fail" | "warn" | "skip";
export interface Check {
  id: string;
  status: CheckStatus;
  detail: string;
  /** What to do when it is not `pass`. */
  fix?: string;
}

/** A licence key in the environment: the kit's own (`KIT_LICENSE_KEY`) and every tool's (`*_LICENSE_KEY`). */
const isLicenceVar = (name: string) => /_LICENSE_KEY$/i.test(name);

/**
 * The environment a child process gets: this one without any licence key, plus `extra` (a key only the child that
 * needs it receives). Installers, helpers and MCP servers never inherit the kit licence key or a tool key.
 */
export function childEnv(
  env: Record<string, string | undefined> = process.env,
  extra: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined && !isLicenceVar(name)) out[name] = value;
  return { ...out, ...extra };
}

/** Spawns without a shell; never throws. Output is stdout + stderr, trimmed. Licence keys are stripped (childEnv). */
export async function spawnRun(argv: string[], options: RunOptions = {}, env?: Record<string, string | undefined>) {
  try {
    const child = Bun.spawn(argv, {
      cwd: options.cwd,
      env: childEnv(env, options.env),
      stdin: options.input === undefined ? "ignore" : "pipe",
      stdout: options.inherit ? "inherit" : "pipe",
      stderr: options.inherit ? "inherit" : "pipe",
    });
    if (options.input !== undefined && child.stdin) {
      child.stdin.write(options.input);
      await child.stdin.end();
    }
    const timer = options.timeoutMs ? setTimeout(() => child.kill(), options.timeoutMs) : undefined;
    const [out, err] = await Promise.all([
      child.stdout instanceof ReadableStream ? new Response(child.stdout).text() : "",
      child.stderr instanceof ReadableStream ? new Response(child.stderr).text() : "",
    ]);
    const code = await child.exited;
    if (timer) clearTimeout(timer);
    return { code, out: `${out}${err}`.trim() };
  } catch (error) {
    return { code: 127, out: error instanceof Error ? error.message : String(error) };
  }
}

export function realDeps(cwd: string): ToolDeps {
  const env = process.env;
  return {
    platform: process.platform,
    env,
    home: homedir(),
    cwd,
    appsDir: "/Applications",
    run: (argv, options) => spawnRun(argv, options, env),
    fetch: (url, init) => fetch(url, { redirect: "follow", ...init }),
    tmp: () => mkdtempSync(join(tmpdir(), "kit-tools-")),
    readStdin: () => Bun.stdin.text(),
  };
}

/** The first executable named `name` on PATH, then in `extra` directories. */
export function which(deps: ToolDeps, name: string, extra: string[] = []): string | null {
  const dirs = [...(deps.env.PATH ?? "").split(delimiter).filter(Boolean), ...extra];
  for (const dir of dirs) {
    const file = join(dir, name);
    if (existsSync(file)) return file;
  }
  return null;
}

/** Replaces every occurrence of a secret in text meant for output. */
export const scrub = (text: string, secret?: string) => (secret ? text.split(secret).join("***") : text);

export const sha256File = (file: string) =>
  new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex") as string;

// --- MCP over stdio: initialize, then one request; enough for tools/list and tools/call. -----------------------

interface RpcMessage {
  id?: number;
  result?: unknown;
  error?: { message?: string };
}

/** One MCP request to a stdio server; resolves with its `result` or throws. */
export async function mcpRequest(
  argv: string[],
  method: string,
  params: Record<string, unknown>,
  env?: Record<string, string | undefined>,
  timeoutMs = 30_000,
): Promise<unknown> {
  const child = Bun.spawn(argv, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    env: childEnv(env),
  });
  const send = (msg: Record<string, unknown>) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const timer = setTimeout(() => child.kill(), timeoutMs);
  try {
    send({
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "kit-tools", version: "1" } },
    });
    await child.stdin.flush();
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("the MCP server exited before it answered");
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (!line.startsWith("{")) continue;
        const msg = JSON.parse(line) as RpcMessage;
        if (msg.id === 1) {
          if (msg.error) throw new Error(msg.error.message ?? "initialize failed");
          send({ method: "notifications/initialized" });
          send({ id: 2, method, params });
          await child.stdin.flush();
        } else if (msg.id === 2) {
          if (msg.error) throw new Error(msg.error.message ?? `${method} failed`);
          return msg.result;
        }
      }
    }
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

/** Calls an MCP tool and parses its first text content as JSON (falls back to the text). */
export async function mcpTool(
  argv: string[],
  tool: string,
  args: Record<string, unknown>,
  env?: Record<string, string | undefined>,
): Promise<unknown> {
  const result = (await mcpRequest(argv, "tools/call", { name: tool, arguments: args }, env)) as {
    content?: { type: string; text?: string }[];
    structuredContent?: unknown;
    isError?: boolean;
  };
  const text = result.content?.find((c) => c.type === "text")?.text ?? "";
  let parsed: unknown = result.structuredContent ?? text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  if (result.isError) throw new Error(typeof parsed === "string" ? parsed : JSON.stringify(parsed));
  return parsed;
}

export async function mcpToolNames(argv: string[], env?: Record<string, string | undefined>): Promise<string[]> {
  const result = (await mcpRequest(argv, "tools/list", {}, env)) as { tools?: { name: string }[] };
  return (result.tools ?? []).map((t) => t.name);
}

// --- MCP registration ------------------------------------------------------------------------------------------

export type Agent = "claude" | "codex";
export const AGENTS: Agent[] = ["claude", "codex"];

/**
 * The agents to register an MCP server for: `--agent` (claude, codex, all, none), else the agent this command runs
 * in (its environment says so), else every one of them installed on this machine.
 */
export function agentsFor(deps: ToolDeps, choice?: string): Agent[] {
  if (choice === "none") return [];
  if (choice === "all") return [...AGENTS];
  if (choice) {
    if (!AGENTS.includes(choice as Agent)) throw new Error(`--agent must be claude, codex, all or none`);
    return [choice as Agent];
  }
  const e = deps.env;
  if (e.CLAUDECODE || e.CLAUDE_CODE_ENTRYPOINT) return ["claude"];
  if (e.CODEX_SANDBOX || e.CODEX_THREAD_ID || e.CODEX_MANAGED_BY_NPM) return ["codex"];
  return AGENTS.filter((a) => which(deps, a));
}

export const codexConfig = (deps: ToolDeps) => join(deps.env.CODEX_HOME || join(deps.home, ".codex"), "config.toml");

const tomlString = (s: string) => JSON.stringify(s);
/** A bare TOML key when it can be one, else a quoted one. */
const tomlKey = (s: string) => (/^[A-Za-z0-9_-]+$/.test(s) ? s : tomlString(s));

export interface McpServer {
  /** Names the agent may already know it by; the first is the one the kit writes. */
  names: string[];
  command: string;
  args: string[];
  /** Claude Code scope: project (the repo's .mcp.json) or user. */
  scope: "project" | "user";
}

/** The Codex config parsed as TOML: `{}` when there is no file, null when it does not parse. */
function codexServers(text: string): Record<string, unknown> | null {
  try {
    const parsed = Bun.TOML.parse(text) as { mcp_servers?: unknown };
    const servers = parsed.mcp_servers;
    return typeof servers === "object" && servers !== null ? (servers as Record<string, unknown>) : {};
  } catch {
    return null;
  }
}

/** Is the server registered for this agent (under any of its names)? */
export async function mcpRegistered(deps: ToolDeps, agent: Agent, server: McpServer): Promise<boolean> {
  if (agent === "codex") {
    const file = codexConfig(deps);
    if (!existsSync(file)) return false;
    const servers = codexServers(readFileSync(file, "utf8"));
    return !!servers && server.names.some((n) => n in servers);
  }
  const claude = which(deps, "claude");
  if (!claude) return false;
  for (const name of server.names) {
    const got = await deps.run([claude, "mcp", "get", name], { cwd: deps.cwd, timeoutMs: 20_000 });
    if (got.code === 0) return true;
  }
  return false;
}

/** A lock older than this was left by a writer that died: it is taken over. */
const STALE_LOCK_MS = 60_000;

/** Holds `<file>.kit-lock` (created exclusively) while `fn` runs; waits up to ~5 s for another writer. */
async function withLock<T>(file: string, fn: () => T): Promise<T> {
  const lock = `${file}.kit-lock`;
  for (let i = 0; ; i++) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) {
          rmSync(lock, { force: true });
          continue;
        }
      } catch {}
      if (i >= 50) throw error;
      await Bun.sleep(100);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * Adds `[mcp_servers.<name>]` to the Codex config: parses it as TOML first (a config that does not parse is left
 * alone), appends the table so every other line stays as it was, checks the result parses with the new entry, and
 * replaces the file atomically (temp file + rename, same mode) under a lock, re-reading it inside the lock.
 */
function addCodexServer(file: string, name: string, server: McpServer): Step {
  const id = "mcp-codex";
  const before = existsSync(file) ? readFileSync(file, "utf8") : "";
  const servers = codexServers(before);
  if (!servers)
    return { id, status: "failed", detail: `codex: ${file} is not valid TOML; fix it, then run this again` };
  if (server.names.some((n) => n in servers))
    return { id, status: "skipped", detail: `codex: MCP server ${name} is already registered` };
  const block = `[mcp_servers.${tomlKey(name)}]\ncommand = ${tomlString(server.command)}\nargs = [${server.args.map(tomlString).join(", ")}]\n`;
  const after = `${before}${before && !before.endsWith("\n") ? "\n" : ""}${before ? "\n" : ""}${block}`;
  const check = codexServers(after);
  if (!check || !(name in check))
    return {
      id,
      status: "failed",
      detail: `codex: ${file} defines mcp_servers in a form a new table cannot extend; add [mcp_servers.${name}] (command ${server.command}) by hand`,
    };
  // Replace the real file (a dotfiles symlink stays a symlink), with its mode kept whatever the umask.
  const target = existsSync(file) ? realpathSync(file) : file;
  const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o600;
  const tmp = join(dirname(target), `.${basename(target)}.kit-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(tmp, after, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
  return { id, status: "done", detail: `codex: added [mcp_servers.${name}] to ${file}` };
}

/** Registers the server for the agent unless it is there already. */
export async function registerMcp(deps: ToolDeps, agent: Agent, server: McpServer): Promise<Step> {
  const id = `mcp-${agent}`;
  const name = server.names[0] ?? "";
  if (agent === "codex") {
    const file = codexConfig(deps);
    mkdirSync(dirname(file), { recursive: true });
    try {
      return await withLock(file, () => addCodexServer(file, name, server));
    } catch (error) {
      return { id, status: "failed", detail: `codex: could not update ${file}: ${(error as Error).message}` };
    }
  }
  if (await mcpRegistered(deps, agent, server))
    return { id, status: "skipped", detail: `${agent}: MCP server ${name} is already registered` };
  const claude = which(deps, "claude");
  if (!claude) return { id, status: "failed", detail: "claude: the claude command is not on PATH" };
  const argv = [claude, "mcp", "add", "--scope", server.scope, name, "--", server.command, ...server.args];
  const added = await deps.run(argv, { cwd: deps.cwd, timeoutMs: 30_000 });
  return added.code === 0
    ? { id, status: "done", detail: `claude: registered MCP server ${name} (scope ${server.scope})` }
    : { id, status: "failed", detail: `claude mcp add failed (exit ${added.code}): ${added.out.slice(0, 300)}` };
}

/** One doctor check over the agents: pass when any of them has the server. */
export async function mcpCheck(deps: ToolDeps, server: McpServer, fixCommand: string): Promise<Check> {
  const found: Agent[] = [];
  for (const agent of AGENTS) if (await mcpRegistered(deps, agent, server)) found.push(agent);
  return found.length
    ? { id: "mcp", status: "pass", detail: `MCP server registered for ${found.join(", ")}` }
    : {
        id: "mcp",
        status: "fail",
        detail: `no agent (claude, codex) has the MCP server ${server.names[0]}`,
        fix: fixCommand,
      };
}
