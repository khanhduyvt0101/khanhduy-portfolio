// Credentialed API relay of a boxed session (standard `security.md` rule 22): a job may let its first session call
// named services (a paid keyword-data API, a read API) through the runner, which adds the credential. Same transport
// idea as the model relay (`relay.ts`): the box sees 127.0.0.1:41102, a bridge forwards to a unix socket bound only
// into that box, and this server (runner side, outside the box) checks each request against the job's declared
// service table and sends it on. The session never holds the credential. Checks: exact `METHOD /path` allow-list
// (`*` = one path segment of [A-Za-z0-9_-]), no query string, JSON bodies only and capped, keys the job forbids (e.g.
// a callback URL that would send results elsewhere) refused anywhere in the body, no redirects followed, answers
// capped and redacted, one request at a time per service, request and cost caps per run.

import { chmodSync } from "node:fs";
import type { Server } from "bun";
import { canaryHit } from "../trust/decide.ts";
import type { ServiceSpec } from "../types.ts";
import { knownSecrets } from "../util.ts";

/** Marker for a JSON value nested deeper than the scan reads: the caller treats it as a hit (withheld/refused). */
const TOO_DEEP = "\u0000kit-too-deep\u0000";

/** Every string (keys too) in a JSON value, depth-capped (deeper = `TOO_DEEP`). */
function allStrings(v: unknown, depth = 0): string[] {
  if (depth > 32) return [TOO_DEEP];
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap((x) => allStrings(x, depth + 1));
  if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => [k, ...allStrings(x, depth + 1)]);
  return [];
}

function decodeURIComponentSafe(p: string): string {
  try {
    return `${p}\n${decodeURIComponent(p)}`;
  } catch {
    return p;
  }
}

export const SERVICE_PORT = 41102;
export const BOX_SERVICE_SOCK = "/run/kit-sandbox/services.sock";

export interface ServiceStats {
  requests: number;
  denied: number;
  /** an answer whose cost could not be counted (too large, not JSON, cut off): no more calls this run */
  uncertain?: boolean;
  /** a request held a canary value (refused; reported by the runner) */
  canary?: boolean;
  /** sum of the answers' `costField` (the vendor's own price of each call) */
  cost: number;
}

export interface Services {
  stop(): void;
  stats: Record<string, ServiceStats>;
}

/** Defaults of a declared service (config may tighten or widen within the limits `config.ts` checks). */
export const SERVICE_DEFAULTS = { maxRequests: 30, maxBodyBytes: 8192, maxResponseBytes: 2 * 1024 * 1024 };

/** Does `METHOD /path` match one allowed entry (`*` = one plain path segment)? */
export function serviceAllowed(allow: readonly string[], method: string, path: string): boolean {
  const segs = path.split("/");
  return allow.some((a) => {
    const [m = "", p = ""] = a.split(" ");
    if (m !== method) return false;
    const want = p.split("/");
    return (
      want.length === segs.length &&
      want.every((w, i) => (w === "*" ? /^[A-Za-z0-9_-]+$/.test(segs[i] ?? "") : w === segs[i]))
    );
  });
}

/** The first forbidden key anywhere in a JSON value (case-insensitive), or "". */
export function forbiddenKey(v: unknown, deny: readonly string[], depth = 0): string {
  if (!deny.length || depth > 16) return depth > 16 ? "(nested too deep)" : "";
  if (Array.isArray(v)) {
    for (const x of v) {
      const k = forbiddenKey(x, deny, depth + 1);
      if (k) return k;
    }
    return "";
  }
  if (v && typeof v === "object")
    for (const [k, x] of Object.entries(v)) {
      if (deny.includes(k.toLowerCase())) return k;
      const inner = forbiddenKey(x, deny, depth + 1);
      if (inner) return inner;
    }
  return "";
}

/** The credential headers of a service from the runner's environment; null when a named variable is not set. */
export function credentialHeaders(
  spec: ServiceSpec,
  env: Record<string, string | undefined>,
): Record<string, string> | null {
  const a = spec.auth;
  if ("basic" in a) {
    const [u, p] = a.basic.map((n) => env[n]);
    return u && p ? { authorization: `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}` } : null;
  }
  if ("bearer" in a) return env[a.bearer] ? { authorization: `Bearer ${env[a.bearer]}` } : null;
  // a command's value is read by the runner before the session (`resolveCommandAuth`) into `env[KIT_SERVICE_AUTH_<id>]`
  const name = "env" in a ? a.env : "";
  return name && env[name] ? { [a.header.toLowerCase()]: env[name] as string } : null;
}

async function readUpTo(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const part of body) {
    n += part.byteLength;
    if (n > max) return null;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/**
 * Serve the job's services on `sock` for one session (0666: the box's uid is not known before it starts; the socket's
 * directory is bound only into this box). `run` holds the run's totals across its sessions (caps are per run).
 */
export function startServices(
  sock: string,
  specs: Record<string, ServiceSpec>,
  env: Record<string, string | undefined>,
  run: Record<string, ServiceStats> = Object.create(null),
  canaries: readonly string[] = [],
): Services {
  for (const id of Object.keys(specs)) if (!Object.hasOwn(run, id)) run[id] = { requests: 0, denied: 0, cost: 0 };
  const busy = new Set<string>();
  const secrets = knownSecrets(env);
  // the credential's own parts: an answer that holds one (an echoing vendor) never reaches the box
  const credParts = Object.values(specs).flatMap((sp) => {
    const v = Object.values(credentialHeaders(sp, env) ?? {});
    const basic = v.flatMap((x) => {
      const m = /^Basic (.+)$/i.exec(x);
      if (!m) return [];
      // login and password: split at the first colon only (a password may hold one)
      const plain = Buffer.from(m[1] ?? "", "base64").toString("utf8");
      const at = plain.indexOf(":");
      return at < 0 ? [plain] : [plain.slice(0, at), plain.slice(at + 1)];
    });
    // every part of 4+ characters (shorter ones would match ordinary text)
    return [...v, ...v.map((x) => x.replace(/^(Basic|Bearer) /i, "")), ...basic].filter((x) => x.length >= 4);
  });
  /** Does `text` (raw, and its JSON strings decoded) hold one of `values`? */
  const holds = (text: string, values: readonly string[]) => {
    if (!values.length) return false;
    let all = text;
    try {
      all = `${text}\n${allStrings(JSON.parse(text)).join("\n")}`;
    } catch {
      // not JSON: the text as it is
    }
    return all.includes(TOO_DEEP) || values.some((v) => all.includes(v));
  };
  const options = {
    unix: sock,
    async fetch(req: Request, _srv: Server<undefined>) {
      const url = new URL(req.url);
      const [, id = "", ...rest] = url.pathname.split("/");
      const spec = Object.hasOwn(specs, id) ? specs[id] : undefined;
      const st = spec ? run[id] : undefined;
      const deny = (status: number, why: string) => {
        if (st) st.denied += 1;
        return new Response(`kit service relay: ${why}\n`, { status });
      };
      if (!spec || !st) return deny(404, `no service ${id.slice(0, 40)} for this job`);
      const path = `/${rest.join("/")}`;
      if (url.search) return deny(403, "query strings are not passed on");
      if (!serviceAllowed(spec.allow, req.method, path))
        return deny(403, `${req.method} ${path.slice(0, 120)} not allowed`);
      if (st.requests >= (spec.maxRequests ?? SERVICE_DEFAULTS.maxRequests))
        return deny(403, "request cap of this run reached");
      if (spec.maxCostUsd !== undefined && st.cost >= spec.maxCostUsd) return deny(403, "cost cap of this run reached");
      if (st.uncertain) return deny(403, "an earlier answer's cost is unknown: closed for this run");
      // the run's canaries never leave in a path
      if (canaryHit(decodeURIComponentSafe(path), canaries)) {
        st.canary = true;
        return deny(403, "decision deny: the request holds a protected value");
      }
      if (holds(decodeURIComponentSafe(path), [...secrets, ...credParts]))
        return deny(403, "the request holds a credential");
      if (busy.has(id)) return deny(503, "one request at a time");
      const cred = credentialHeaders(spec, env);
      if (!cred) return deny(503, "the service's credential is not set on the runner");
      busy.add(id);
      try {
        let body: string | undefined;
        if (req.method !== "GET" && req.method !== "HEAD") {
          const b = await readUpTo(req.body, spec.maxBodyBytes ?? SERVICE_DEFAULTS.maxBodyBytes);
          if (b === null) return deny(413, "request body too large");
          if (b.byteLength) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(new TextDecoder().decode(b));
            } catch {
              return deny(400, "the body must be JSON");
            }
            const k = forbiddenKey(
              parsed,
              (spec.denyKeys ?? []).map((x) => x.toLowerCase()),
            );
            if (k) return deny(403, "a field this service refuses is in the body");
            const flat = allStrings(parsed);
            if (flat.includes(TOO_DEEP)) return deny(400, "the body is nested too deep");
            if (canaryHit([JSON.stringify(parsed), ...flat].join("\n"), canaries)) {
              st.canary = true;
              return deny(403, "decision deny: the request holds a protected value");
            }
            if (holds(JSON.stringify(parsed), [...secrets, ...credParts]))
              return deny(403, "the request holds a credential");
            // what goes upstream is what was checked, re-serialised (no duplicate-key or encoding tricks)
            body = JSON.stringify(parsed);
          }
        }
        st.requests += 1;
        // a metered call is in doubt from the moment it leaves until its answer names its cost (a failed fetch, a
        // redirect or a cut answer may still have been charged)
        if (spec.costField) st.uncertain = true;
        let res: Response;
        try {
          res = await fetch(`${spec.url}${path}`, {
            method: req.method,
            headers: {
              ...cred,
              "content-type": "application/json",
              accept: "application/json",
              "accept-encoding": "identity",
            },
            body,
            redirect: "manual",
            signal: req.signal,
          });
        } catch {
          return new Response("kit service relay: upstream unreachable\n", { status: 502 });
        }
        if (res.status >= 300 && res.status < 400)
          return deny(502, "the service answered with a redirect (not followed)");
        const raw = await readUpTo(res.body, spec.maxResponseBytes ?? SERVICE_DEFAULTS.maxResponseBytes);
        if (raw === null) return deny(502, "the answer is too large");
        let text = new TextDecoder().decode(raw);
        if (spec.costField) {
          let c: unknown;
          try {
            c = (JSON.parse(text) as Record<string, unknown>)[spec.costField];
          } catch {
            c = undefined;
          }
          // a stated cost settles the call (any status); none = the call stays in doubt and the service closed
          if (typeof c === "number" && Number.isFinite(c) && c >= 0) {
            st.cost += c;
            st.uncertain = false;
          }
        }
        if (holds(text, credParts)) return deny(502, "the answer held the service's credential: withheld");
        for (const v of secrets) if (text.includes(v)) text = text.replaceAll(v, "[redacted]");
        // a fixed media type: the session gets data, never markup a client would act on
        return new Response(text, { status: res.status, headers: { "content-type": "application/json" } });
      } finally {
        busy.delete(id);
      }
    },
  };
  const server = Bun.serve(options as unknown as Parameters<typeof Bun.serve>[0]);
  chmodSync(sock, 0o666);
  return { stop: () => server.stop(true), stats: run };
}

/**
 * Services whose credential comes from a command: run each once (runner side, its own environment, 20 s) and hand the
 * value on as a private variable of the relay; a failing command leaves the service without a credential (503).
 */
export async function resolveCommandAuth(
  specs: Record<string, ServiceSpec>,
  env: Record<string, string | undefined>,
  run: (command: string) => Promise<{ code: number; stdout: string }>,
): Promise<{ specs: Record<string, ServiceSpec>; env: Record<string, string | undefined> }> {
  const out: Record<string, ServiceSpec> = {};
  const extra: Record<string, string> = {};
  for (const [id, sp] of Object.entries(specs)) {
    if (!("command" in sp.auth)) {
      out[id] = sp;
      continue;
    }
    const name = `KIT_SERVICE_AUTH_${id.toUpperCase().replace(/-/g, "_")}`;
    const r = await run(sp.auth.command).catch(() => ({ code: -1, stdout: "" }));
    const value = r.code === 0 ? r.stdout.trim() : "";
    if (value && !/[\r\n]/.test(value)) extra[name] = value;
    out[id] = { ...sp, auth: { header: sp.auth.header, env: name } };
  }
  return { specs: out, env: { ...env, ...extra } };
}

/** What the session's environment says about its services (no secrets: loopback URLs only). */
export function servicesEnv(ids: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    ids.map((id) => [
      `KIT_SERVICE_${id.toUpperCase().replace(/-/g, "_")}_URL`,
      `http://127.0.0.1:${SERVICE_PORT}/${id}`,
    ]),
  );
}
