/**
 * `fetch` for deploy health and smoke checks that never asks the deploy machine's resolver. A deploy that has just
 * created a custom domain is checked within seconds; if the local resolver was asked before the record existed it
 * caches the NXDOMAIN for the zone's negative TTL (30 min on Cloudflare zones) and every check fails with ENOTFOUND.
 * Here the host is resolved over DNS-over-HTTPS and the connection goes to that address with the real host name as
 * TLS server name and Host header, so certificates are still verified for the real name.
 */
import { request } from "node:https";
import type { LookupFunction } from "node:net";

const DOH = "https://cloudflare-dns.com/dns-query";

/** Addresses of `host` from DNS-over-HTTPS (A first, then AAAA); empty when there is no record yet. */
export async function resolveDoh(host: string, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  for (const type of ["A", "AAAA"]) {
    const response = await fetchImpl(`${DOH}?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await response.json()) as { Answer?: { type: number; data: string }[] };
    const wanted = type === "A" ? 1 : 28;
    const addresses = (body.Answer ?? []).filter((answer) => answer.type === wanted).map((answer) => answer.data);
    if (addresses.length) return addresses;
  }
  return [];
}

/** A lookup function for node:net that always answers with `address`. */
export const fixedLookup =
  (address: string): LookupFunction =>
  (_host, options, callback) => {
    const family = address.includes(":") ? 6 : 4;
    if ((options as { all?: boolean }).all) (callback as Function)(null, [{ address, family }]);
    else callback(null, address, family);
  };

/** fetch-compatible (GET/POST with string body, headers, signal, redirect: manual) over a DoH-resolved address. */
export async function dohFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  const [address] = await resolveDoh(url.hostname);
  if (!address) throw new Error(`${url.hostname}: no DNS record (DNS-over-HTTPS)`);
  const headers = Object.fromEntries(new Headers(init.headers).entries());
  return new Promise((resolve, reject) => {
    const onAbort = () => req.destroy(new Error("The operation timed out."));
    const settle =
      <T>(fn: (value: T) => void) =>
      (value: T) => {
        init.signal?.removeEventListener("abort", onAbort);
        fn(value);
      };
    const req = request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: init.method ?? "GET",
        headers,
        servername: url.hostname,
        lookup: fixedLookup(address),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const out = new Headers();
          for (const [key, value] of Object.entries(res.headers))
            for (const item of ([] as string[]).concat(value ?? [])) out.append(key, item);
          const status = res.statusCode ?? 0;
          const empty = status === 204 || status === 304 || (status >= 100 && status < 200);
          settle(resolve)(new Response(empty ? null : Buffer.concat(chunks), { status, headers: out }));
        });
        res.on("error", settle(reject));
      },
    );
    req.on("error", settle(reject));
    init.signal?.addEventListener("abort", onAbort);
    if (typeof init.body === "string") req.write(init.body);
    req.end();
  });
}
