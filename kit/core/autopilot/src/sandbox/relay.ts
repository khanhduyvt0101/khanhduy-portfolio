// The model relay of a sandboxed session (standard `security.md` rule 10, `sandbox/box.ts`). The session runs in its
// own network namespace and holds no credential: its CLI talks to 127.0.0.1 inside the box, a bridge there forwards
// the bytes to a unix socket that only this box can see, and this relay (run by the runner, outside the box) sends
// each allowed request on to ONE upstream with the credential added. What the session sends as a credential is
// dropped. One relay per session; its counters say how many requests went through and whether the upstream said 429.
// A model request's body is checked too: only the allowed models, no server-side tools (web search/fetch, code
// execution, MCP servers: the provider would act on the session's behalf outside the box), capped per session and run.
// One exception per session: a session whose job may reach every public host (`sandbox.hosts: ["*"]`, security.md
// rule 15) keeps the provider's web search tool, one reviewed version only, called directly by the model (never from
// provider-run code), capped at `WEB_TOOL_MAX_USES` searches per request.

import { createHash } from "node:crypto";
import { chmodSync, readFileSync, statSync } from "node:fs";
import type { Server } from "bun";

/** The host's relay file (`KIT_SANDBOX_RELAY`, JSON, readable by the runner's user only). */
export interface RelayConfig {
  /** where every allowed request goes: https, or http to a loopback address (a local stub model) */
  upstream: string;
  /** headers added to every request: the credential (`authorization`, `x-api-key`, ...) */
  headers: Record<string, string>;
  /** `METHOD /path` prefixes that may pass (default `DEFAULT_ALLOW`): never the whole upstream API */
  allow: string[];
  /** per session: requests and request-body bytes (a box cannot burn the account) */
  maxRequests: number;
  maxBodyBytes: number;
  /** per run (all sessions of one run together) */
  maxRunRequests: number;
  maxRunBodyBytes: number;
  /** model ids a request may name (`*` at the end = prefix); empty = any */
  models: string[];
  /** cap on a request's `max_tokens` / `max_output_tokens` (0 = the session's own) */
  maxOutputTokens: number;
  /** variables the session gets so its CLI uses the relay (no secrets: placeholders like `kit-relay`) */
  env: Record<string, string>;
}

/**
 * Model endpoints of the Anthropic Messages API and the OpenAI Responses / Chat Completions APIs, matched exactly
 * (no batches, files, admin or other sub-paths).
 */
export const DEFAULT_ALLOW = [
  "POST /v1/messages",
  "POST /v1/messages/count_tokens",
  "POST /v1/responses",
  "POST /v1/chat/completions",
  "GET /v1/models",
];

/** What a session sends that names an account or a credential: never passed on (the relay sets its own). */
const DROP = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "proxy-authorization",
  "cookie",
  "chatgpt-account-id",
  "openai-organization",
  "openai-project",
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
]);

const LOOPBACK = /^http:\/\/(127\.\d+\.\d+\.\d+|localhost|\[::1\])(:\d+)?(\/|$)/;

/**
 * Read and check the relay file. Refused (an Error, the caller fails closed): missing, readable by group/others or
 * owned by another user than the runner, no upstream, plain http to a non-loopback host, no credential header.
 */
export function loadRelay(file: string, uid = process.getuid?.() ?? -1): RelayConfig {
  if (!file) throw new Error("no model relay configured (host KIT_SANDBOX_RELAY)");
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(file);
  } catch {
    throw new Error(`model relay file ${file} is missing`);
  }
  if ((st.mode & 0o077) !== 0 || (uid >= 0 && st.uid !== uid))
    throw new Error(`model relay file ${file} must be owned by the runner and readable by it alone (chmod 600)`);
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    throw new Error(`model relay file ${file} is not JSON`);
  }
  const upstream = typeof j.upstream === "string" ? j.upstream.replace(/\/+$/, "") : "";
  if (!/^https:\/\//.test(upstream) && !LOOPBACK.test(upstream))
    throw new Error(`model relay upstream must be https (or http on loopback), got ${upstream || "nothing"}`);
  const strings = (v: unknown) =>
    Object.fromEntries(
      Object.entries(v && typeof v === "object" ? v : {}).filter(
        (e): e is [string, string] => typeof e[1] === "string",
      ),
    );
  const headers = Object.fromEntries(Object.entries(strings(j.headers)).map(([k, v]) => [k.toLowerCase(), v]));
  if (!Object.keys(headers).length) throw new Error(`model relay file ${file} names no credential header`);
  const allow = Array.isArray(j.allow)
    ? j.allow.filter((a): a is string => typeof a === "string" && /^[A-Z]+ \/\S*$/.test(a))
    : DEFAULT_ALLOW;
  const num = (v: unknown, d: number) => (typeof v === "number" && v > 0 ? Math.floor(v) : d);
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x) : []);
  const maxRequests = num(j.maxRequests, 1000);
  const maxBodyBytes = num(j.maxBodyBytes, 256 * 1024 * 1024);
  return {
    upstream,
    headers,
    allow,
    maxRequests,
    maxBodyBytes,
    // an explicit run cap holds even below the session's; the defaults are never below it
    maxRunRequests: num(j.maxRunRequests, Math.max(2000, maxRequests)),
    maxRunBodyBytes: num(j.maxRunBodyBytes, Math.max(768 * 1024 * 1024, maxBodyBytes)),
    models: list(j.models),
    maxOutputTokens: num(j.maxOutputTokens, 0),
    env: strings(j.env),
  };
}

/**
 * Which credential the relay spends (a short hash of upstream + credential headers, never the value): a quota stop
 * of a boxed session pauses only the sessions that use the same credential (`<state>/QUOTA.relay-<id>`).
 */
export function relayCredential(c: Pick<RelayConfig, "upstream" | "headers">): string {
  const h = createHash("sha256").update(c.upstream);
  for (const k of Object.keys(c.headers).sort()) h.update(`\n${k}=${c.headers[k]}`);
  return h.digest("hex").slice(0, 12);
}

/**
 * Tool types the client runs itself (any other `type` is a tool the provider runs: web search/fetch, code execution,
 * file search, remote MCP...). `namespace` groups client tools (its own `tools` are checked the same way); `shell`
 * only with a local environment (a hosted one runs in the provider's container).
 */
const CLIENT_TOOLS = new Set(["custom", "function", "local_shell", "shell", "apply_patch", "namespace"]);

/** anthropic-beta flags that switch on provider-run tools or account resources: never passed on. */
const DROP_BETA = /mcp|code-execution|web-fetch|web-search|files-api|computer-use|skills|container/i;

/**
 * The provider's web search, exactly the reviewed version (the one Claude Code sends) and its beta flag. Later versions
 * can have the provider run code to filter results; web fetch is not needed (the agent's own fetch goes through the
 * egress endpoint and its checks).
 */
const WEB_TOOL = "web_search_20250305";
const WEB_BETA = "web-search-2025-03-05";

/** Searches one request may let the provider run for a web session (each search is billed). */
export const WEB_TOOL_MAX_USES = 8;

/** What one session may use besides the client's own tools. */
export interface SessionTools {
  /** the provider's web search (only for a session that may reach every public host anyway) */
  webTools?: boolean;
}

/** Top-level fields that hand the provider an outside resource or a stored state of the account: removed. */
const DROP_FIELDS = ["mcp_servers", "container", "previous_response_id", "conversation", "prompt", "background"];

/** Forced tool choices that name no provider tool. */
const PLAIN_CHOICES = ["auto", "any", "none", "required", "function", "tool", "custom", "allowed_tools"];

/** Keys whose value is the client's own data (tool call arguments, JSON schemas): never read as provider fields. */
const OPAQUE = new Set(["input_schema", "parameters", "schema", "arguments"]);

const modelOk = (models: readonly string[], m: unknown) =>
  !models.length ||
  (typeof m === "string" && models.some((p) => (p.endsWith("*") ? m.startsWith(p.slice(0, -1)) : m === p)));

/**
 * Something in a message the provider would fetch or look up for the session (an outside URL, an uploaded file or a
 * stored item of the account): a way out of the box without a tool. Inline data (base64, `data:` URLs), text and
 * the session's own items are fine.
 */
function outsideRef(o: Record<string, unknown>): string | null {
  const src = o.source as { type?: unknown } | undefined;
  if (src && typeof src === "object" && (src.type === "url" || src.type === "file")) return `a ${src.type} source`;
  for (const k of ["file_id", "file_url"]) if (typeof o[k] === "string") return k;
  const img = o.image_url as unknown;
  const url = typeof img === "string" ? img : img && typeof img === "object" ? (img as { url?: unknown }).url : null;
  if (typeof url === "string" && !url.startsWith("data:")) return "an image URL";
  if (o.type === "item_reference") return "a stored item reference";
  return null;
}

/**
 * The checked body of a model request: refused (a string: why) when it names a model outside `models`, points the
 * provider at an outside URL / stored file / stored item, or nests deeper than 64; provider-run tools removed from
 * EVERY tool list in the body (also those inside input items), forced choices of removed tools dropped,
 * `mcp_servers`, `container` and stored-state fields removed; the output cap lowered (or set) to `maxOutputTokens`.
 * Tool call arguments and schemas are the client's data and pass as they are. The validated value is always what
 * goes on (re-serialized: no duplicate-key reading the upstream could take differently).
 */
export function checkBody(
  cfg: Pick<RelayConfig, "models" | "maxOutputTokens">,
  body: ArrayBuffer,
  path = "/v1/messages",
  tools: SessionTools = {},
): { body: ArrayBuffer; stripped: number } | string {
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return "request body is not UTF-8 JSON";
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return "request body is not a JSON object";
  if (!modelOk(cfg.models, j.model)) return `model ${String(j.model).slice(0, 80)} not allowed`;
  let stripped = 0;
  let refused: string | null = null;
  const removed = new Set<unknown>();
  const clientTool = (t: unknown) => {
    const o = t && typeof t === "object" ? (t as { type?: unknown; environment?: { type?: unknown } }) : {};
    const type = o.type;
    if (type === "shell" && o.environment && o.environment.type !== "local") return false;
    return (
      type === undefined ||
      (typeof type === "string" && (CLIENT_TOOLS.has(type) || (!!tools.webTools && type === WEB_TOOL)))
    );
  };
  const choices: Record<string, unknown>[] = [];
  const walk = (v: unknown, depth: number): void => {
    if (refused || !v || typeof v !== "object") return;
    if (depth > 64) {
      refused = "request nests too deep";
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    const o = v as Record<string, unknown>;
    const ref = outsideRef(o);
    if (ref) {
      refused = `${ref} in the request (the provider would fetch it outside the box)`;
      return;
    }
    // an input item that is only an id points at a stored item of the account
    const keys = Object.keys(o);
    if (keys.length === 1 && keys[0] === "id" && depth <= 3) {
      refused = "a stored item reference in the request";
      return;
    }
    if (Array.isArray(o.tools)) {
      if (o.tools.some((t) => !t || typeof t !== "object" || Array.isArray(t))) {
        refused = "a tool entry that is not an object";
        return;
      }
      const keep = o.tools.filter(clientTool);
      for (const t of o.tools)
        if (!keep.includes(t))
          removed.add((t as { name?: unknown; type?: unknown }).name ?? (t as { type?: unknown }).type);
      stripped += o.tools.length - keep.length;
      o.tools = keep;
      // a kept web search runs at most WEB_TOOL_MAX_USES times per request (each search is billed), called by the
      // model only: who else may call it is the provider's to decide, so the field goes
      for (const t of keep) {
        const w = t as { type?: unknown; max_uses?: unknown; allowed_callers?: unknown };
        if (w.type !== WEB_TOOL) continue;
        delete w.allowed_callers;
        w.max_uses =
          typeof w.max_uses === "number" && Number.isFinite(w.max_uses) && w.max_uses >= 1
            ? Math.min(Math.floor(w.max_uses), WEB_TOOL_MAX_USES)
            : WEB_TOOL_MAX_USES;
      }
    }
    if (o.tool_choice && typeof o.tool_choice === "object") choices.push(o);
    for (const [k, x] of Object.entries(o)) {
      // a tool call's own input is the client's data (it may hold any key): not provider fields
      if (OPAQUE.has(k) || (k === "input" && (o.type === "tool_use" || o.type === "server_tool_use"))) continue;
      walk(x, depth + 1);
    }
  };
  walk(j, 0);
  if (refused) return refused;
  // a forced choice of a removed tool (by name or by a provider tool type) goes: the model picks itself
  for (const o of choices) {
    const c = o.tool_choice as { type?: unknown; name?: unknown };
    if ((c.name !== undefined && removed.has(c.name)) || !PLAIN_CHOICES.includes(String(c.type))) delete o.tool_choice;
  }
  for (const k of DROP_FIELDS)
    if (k in j) {
      delete j[k];
      stripped += 1;
    }
  if (cfg.maxOutputTokens) {
    const key = path.endsWith("/responses")
      ? "max_output_tokens"
      : path.endsWith("/chat/completions")
        ? "max_completion_tokens"
        : "max_tokens";
    for (const k of ["max_tokens", "max_output_tokens", "max_completion_tokens"])
      if (typeof j[k] === "number" && (j[k] as number) > cfg.maxOutputTokens) j[k] = cfg.maxOutputTokens;
    // Chat Completions still takes the legacy `max_tokens` as its cap; elsewhere only the endpoint's own field counts
    const capped = typeof j[key] === "number" || (key === "max_completion_tokens" && typeof j.max_tokens === "number");
    if (!path.endsWith("/count_tokens") && !capped) j[key] = cfg.maxOutputTokens;
    if (typeof j.n === "number" && j.n > 1) j.n = 1;
  }
  return { body: new TextEncoder().encode(JSON.stringify(j)).buffer as ArrayBuffer, stripped };
}

/**
 * What a 429 says: `used` = the account's quota or plan limit is used up (a structured signal: Anthropic's unified
 * rate-limit status `rejected`, an `insufficient_quota` / `usage_limit_reached` error, a usage-limit message), with the
 * reset time the upstream named; otherwise a short rate limit with its Retry-After.
 */
export function quotaOf(
  res: { headers: Headers },
  text: string,
  now = Date.now(),
): { used: boolean; until: number | null } {
  const unified = res.headers.get("anthropic-ratelimit-unified-status");
  const used =
    unified === "rejected" ||
    /insufficient_quota|usage_limit_reached|usage[_ ]limit|quota (exceeded|exhausted)|hit your (\d+-hour |weekly |daily )?limit/i.test(
      text,
    );
  const reset = Number(res.headers.get("anthropic-ratelimit-unified-reset") ?? Number.NaN);
  const after = Number(res.headers.get("retry-after") ?? Number.NaN);
  const until =
    used && Number.isFinite(reset) && reset > 0
      ? reset * 1000
      : Number.isFinite(after) && after >= 0
        ? now + after * 1000
        : null;
  return { used, until };
}

/** Is `METHOD /path` (query stripped) exactly one of the allowed endpoints? */
export function allowed(allow: readonly string[], method: string, path: string): boolean {
  return allow.some((a) => {
    const [m = "", p = ""] = a.split(" ");
    return m === method && path === p;
  });
}

/** One request body at most (a model request with a long context is a few MB), and requests at once. */
const MAX_REQUEST = 32 * 1024 * 1024;
const MAX_IN_FLIGHT = 8;

/** The first `max` bytes of an answer as text (the rest is not read). */
async function readHead(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    while (n < max) {
      const r = await reader.read();
      if (r.done) break;
      parts.push(r.value);
      n += r.value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(parts).subarray(0, max));
}

/** The body, read up to `max` bytes; null when it is longer (a chunked body has no length to check first). */
async function readCapped(req: Request, max: number): Promise<ArrayBuffer | null> {
  if (!req.body) return new ArrayBuffer(0);
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const part of req.body) {
    n += part.byteLength;
    if (n > max) return null;
    parts.push(part);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out.buffer;
}

export interface RelayStats {
  requests: number;
  denied: number;
  status429: number;
  bytes: number;
  /** provider-run tools / MCP servers / stored-state fields removed from requests */
  stripped: number;
  /**
   * The upstream's newest 429 that no 2xx answer has followed since (a recovered rate limit is no evidence):
   * `credential` = the relay credential that request spent, `used` = the quota is used up (structured signal),
   * `until` = the reset or Retry-After time the upstream named.
   */
  limited: { credential: string; used: boolean; until: number | null } | null;
}

/** What all sessions of one run sent together (the run caps). */
export interface RelayBudget {
  requests: number;
  bytes: number;
}

export interface Relay {
  stop(): void;
  stats: RelayStats;
}

/**
 * A session's quota evidence from its relay (the only quota signal a box gives; its own output never counts). The
 * runner counts it only when the session failed: `used` = the upstream said the quota is used up (pause until its
 * reset time), else the upstream's newest answer was a 429 (a short pause: its Retry-After, at most `SHORT_MAX_MS`).
 */
export interface RelayQuota {
  /** `relayCredential` of the credential the 429-ed request spent */
  credential: string;
  used: boolean;
  /** reset / Retry-After time the upstream named, else null */
  until: number | null;
  why: string;
}

export function relayQuota(stats: RelayStats): RelayQuota | null {
  const l = stats.limited;
  if (!l) return null;
  return {
    ...l,
    why: l.used ? "the model upstream said the quota is used up (429)" : "the model upstream's newest answer was 429",
  };
}

/**
 * Serve the relay on `sock` (made 0666: the box's uid is not known before it starts; the socket's directory is the
 * runner's own and is bound only into this box). `file` is read again for each request so a renewed credential is
 * used at once.
 */
export function startRelay(
  file: string,
  sock: string,
  uid?: number,
  run: RelayBudget = { requests: 0, bytes: 0 },
  tools: SessionTools = {},
): Relay {
  const first = loadRelay(file, uid);
  const stats: RelayStats = {
    requests: 0,
    denied: 0,
    status429: 0,
    bytes: 0,
    stripped: 0,
    limited: null,
  };
  let inFlight = 0;
  const deny = (status: number, why: string) => {
    stats.denied += 1;
    return new Response(`kit relay: ${why}\n`, { status });
  };
  // Bun's 10 s idle default would cut a model answer that pauses (the unix variant's types omit the option; the
  // runtime honours it); 0 = no idle cut, the unit's runtime bounds the session
  const options = {
    unix: sock,
    idleTimeout: 0,
    async fetch(req: Request, srv: Server<undefined>) {
      // a model answer may stream with long pauses: no idle cut on this request (the unit's runtime bounds it)
      srv.timeout(req, 0);
      // one consistent view per request: the file is read again (a renewed credential counts at once), but the
      // destination and the session's caps stay those the session started with
      let cfg: RelayConfig;
      try {
        cfg = loadRelay(file, uid);
      } catch (e) {
        return deny(503, e instanceof Error ? e.message : String(e));
      }
      if (cfg.upstream !== first.upstream) return deny(503, "the relay's upstream changed during the session");
      const url = new URL(req.url);
      if (!allowed(first.allow, req.method, url.pathname))
        return deny(403, `${req.method} ${url.pathname} not allowed`);
      // the caps answer 403 (not 429: a 429 would read as the account's quota to the session and the runner)
      if (stats.requests >= first.maxRequests) return deny(403, "request cap of this session reached");
      if (run.requests >= first.maxRunRequests) return deny(403, "request cap of this run reached");
      if (inFlight >= MAX_IN_FLIGHT) return deny(503, "too many requests at once");
      const size = Number(req.headers.get("content-length") ?? 0);
      if (size > MAX_REQUEST) return deny(413, "request too large");
      if (stats.bytes + size > first.maxBodyBytes) return deny(413, "byte cap of this session reached");
      if (run.bytes + size > first.maxRunBodyBytes) return deny(413, "byte cap of this run reached");
      stats.requests += 1;
      run.requests += 1;
      inFlight += 1;
      let held = false;
      try {
        const headers = new Headers();
        for (const [k, v] of req.headers) if (!DROP.has(k.toLowerCase())) headers.set(k, v);
        for (const [k, v] of Object.entries(cfg.headers)) headers.set(k, v);
        headers.set("accept-encoding", "identity");
        const beta = headers.get("anthropic-beta");
        if (beta !== null) {
          const keep = beta
            .split(",")
            .map((x) => x.trim())
            .filter((x) => x && (!DROP_BETA.test(x) || (!!tools.webTools && x.toLowerCase() === WEB_BETA)));
          if (keep.length) headers.set("anthropic-beta", keep.join(","));
          else headers.delete("anthropic-beta");
        }
        let body = req.method === "GET" || req.method === "HEAD" ? undefined : await readCapped(req, MAX_REQUEST);
        if (body === null) return deny(413, "request too large");
        stats.bytes += body?.byteLength ?? 0;
        run.bytes += body?.byteLength ?? 0;
        if (stats.bytes > first.maxBodyBytes) return deny(413, "byte cap of this session reached");
        if (run.bytes > first.maxRunBodyBytes) return deny(413, "byte cap of this run reached");
        if (body !== undefined && req.method === "POST") {
          const checked = checkBody(first, body, url.pathname, tools);
          if (typeof checked === "string") return deny(403, checked);
          stats.stripped += checked.stripped;
          // what goes upstream is the validated value (a rewrite can be longer: it counts)
          const grown = checked.body.byteLength - body.byteLength;
          if (grown > 0) {
            stats.bytes += grown;
            run.bytes += grown;
            if (stats.bytes > first.maxBodyBytes) return deny(413, "byte cap of this session reached");
            if (run.bytes > first.maxRunBodyBytes) return deny(413, "byte cap of this run reached");
          }
          body = checked.body;
        }
        let res: Response;
        try {
          res = await fetch(`${first.upstream}${url.pathname}${url.search}`, {
            method: req.method,
            headers,
            body,
            redirect: "manual",
            signal: req.signal, // the session hung up: the upstream call stops too
          });
        } catch {
          return new Response("kit relay: upstream unreachable\n", { status: 502 });
        }
        const out = new Headers();
        for (const [k, v] of res.headers)
          if (!["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie"].includes(k))
            out.set(k, v);
        if (res.status >= 200 && res.status < 300) stats.limited = null;
        if (res.status === 429) {
          // recorded at once from the headers; the body (at most 64 KB) can only add to it while it is still the
          // newest answer (a 2xx that came meanwhile wins)
          stats.status429 += 1;
          const head = quotaOf(res, "");
          const mark = { credential: relayCredential(cfg), used: head.used, until: head.until };
          stats.limited = mark;
          const text = await readHead(res, 64 * 1024).catch(() => "");
          const q = quotaOf(res, text);
          if (stats.limited === mark) stats.limited = { ...mark, used: q.used, until: q.until };
          return new Response(text, { status: 429, headers: out });
        }
        if (!res.body) return new Response(null, { status: res.status, headers: out });
        // a streamed answer holds its slot until it ends (the in-flight cap counts live streams, not headers)
        const reader = res.body.getReader();
        let open = true;
        const done = () => {
          if (open) {
            open = false;
            inFlight -= 1;
          }
        };
        held = true;
        const stream = new ReadableStream<Uint8Array>({
          async pull(c) {
            try {
              const r = await reader.read();
              if (r.done) {
                done();
                c.close();
              } else c.enqueue(r.value);
            } catch (e) {
              done();
              c.error(e);
            }
          },
          cancel(why) {
            done();
            return reader.cancel(why);
          },
        });
        return new Response(stream, { status: res.status, headers: out });
      } finally {
        if (!held) inFlight -= 1;
      }
    },
  };
  const server = Bun.serve(options as unknown as Parameters<typeof Bun.serve>[0]);
  chmodSync(sock, 0o666);
  return { stop: () => server.stop(true), stats };
}
