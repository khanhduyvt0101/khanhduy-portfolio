/**
 * HTTP status of a release URL as the public internet sees it. A host created by the release itself (a new site or
 * API name) is often not in the local resolver yet: the host's upstream resolver cached its NXDOMAIN (negative TTL
 * up to the zone's SOA minimum, ~30 min) from a lookup before the record existed. The Kit's verify and the Tier A
 * probe must not read that as "the release is down": when the local lookup fails, the name is resolved over DNS over
 * HTTPS at public resolvers (no negative cache of ours in the way) and the URL is fetched at that address with the
 * real host name (curl `--resolve`: TLS SNI and certificate check stay on the name).
 */
import { spawnSync } from "node:child_process";

/** DNS over HTTPS (JSON API) endpoints by IP: their own name needs no lookup. */
export const DOH = ["https://1.1.1.1/dns-query", "https://8.8.8.8/resolve"];

export interface ReachDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** `curl` at a fixed address: the status, 0 when it could not connect. */
  curlAt: (url: string, host: string, port: number, ip: string, ms: number) => number;
}

const realCurlAt = (url: string, host: string, port: number, ip: string, ms: number): number => {
  const addr = ip.includes(":") ? `[${ip}]` : ip;
  const r = spawnSync(
    "curl",
    [
      "-sS",
      "-o",
      "/dev/null",
      "-w",
      "%{http_code}",
      "--max-time",
      String(Math.max(1, Math.ceil(ms / 1000))),
      "-H",
      "cache-control: no-cache",
      "--resolve",
      `${host}:${port}:${addr}`,
      url,
    ],
    { encoding: "utf8", timeout: ms + 2000 },
  );
  return Number(r.stdout?.trim()) || 0;
};

export const realDeps: ReachDeps = { fetch: (u, i) => fetch(u, i), curlAt: realCurlAt };

/** A local lookup failure (the name does not resolve here), as opposed to a refused or timed-out connection. */
export function isLookupError(e: unknown): boolean {
  const code = (e as { code?: string })?.code ?? "";
  return code === "ENOTFOUND" || code === "EAI_AGAIN" || /getaddrinfo|ENOTFOUND|DNS/i.test(String(e));
}

/** Addresses of `host` from public DoH resolvers (A first, then AAAA); [] when none answers with one. */
export async function dohLookup(host: string, ms: number, deps: ReachDeps = realDeps): Promise<string[]> {
  for (const type of ["A", "AAAA"]) {
    for (const base of DOH) {
      try {
        const r = await deps.fetch(`${base}?name=${encodeURIComponent(host)}&type=${type}`, {
          headers: { accept: "application/dns-json" },
          signal: AbortSignal.timeout(ms),
        });
        if (!r.ok) continue;
        const body = (await r.json()) as { Status?: number; Answer?: { type: number; data: string }[] };
        const want = type === "A" ? 1 : 28;
        const ips = (body.Answer ?? []).filter((a) => a.type === want).map((a) => a.data);
        if (ips.length) return ips;
      } catch {}
    }
  }
  return [];
}

/**
 * HTTP status of `url` (0 = not reachable). Local resolver first; on a lookup failure the public DoH answer is used.
 */
export async function reachStatus(url: string, ms: number, deps: ReachDeps = realDeps): Promise<number> {
  try {
    const r = await deps.fetch(url, { signal: AbortSignal.timeout(ms), headers: { "cache-control": "no-cache" } });
    return r.status;
  } catch (e) {
    if (!isLookupError(e)) return 0;
  }
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 0;
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
  for (const ip of await dohLookup(host, ms, deps)) {
    const status = deps.curlAt(url, host, port, ip, ms);
    if (status) return status;
  }
  return 0;
}
