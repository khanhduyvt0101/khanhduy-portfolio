// Host-only HTTP client pinned to a verified public address.
import dns from "node:dns/promises";
import { isIP } from "node:net";

/** Accept public unicast addresses, including mapped public IPv4. */
export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a = 0, b = 0, c = 0] = ip.split(".").map(Number);
    return !(
      [0, 10, 127].includes(a) ||
      a >= 224 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (isIP(ip) !== 6 || ip.includes("%")) return false;
  const canonical = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  if (canonical.startsWith("::ffff:")) {
    const octets = canonical
      .slice(7)
      .split(":")
      .flatMap((hex) => {
        const n = Number.parseInt(hex, 16);
        return [n >> 8, n & 255];
      });
    return isPublicAddress(octets.join("."));
  }
  // Global unicast only, excluding special-purpose, documentation and transition ranges.
  return (
    /^[23][a-f0-9]{3}:/.test(canonical) &&
    !/^(2001:(?:[\da-f]{1,2}|1[\da-f]{2}|db8):|2001::|2002:|3ff[0-f]:)/.test(canonical)
  );
}

type Options = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  maxRedirects?: number;
  timeoutMs?: number;
  maxBytes?: number;
};

async function read(response: Response, maxBytes: number) {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (!(size <= maxBytes)) {
      void reader.cancel().catch(() => {});
      throw new Error("fetch refused: body too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/** Bound DNS, redirects and decoded body consumption by one deadline. */
export async function publicFetch(value: string | URL, opts: Options = {}) {
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 15_000);
  const deadline = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  async function run() {
    let url = new URL(value);
    let method = opts.method ?? "GET";
    let body = opts.body ?? null;
    let headers = new Headers(opts.headers);
    for (let hop = 0; ; hop++) {
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
        throw new Error("fetch refused: invalid URL");
      const host = url.hostname.replace(/^\[|\]$/g, "");
      const addresses = isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
      const address = addresses[0];
      if (!address || !addresses.every(isPublicAddress)) throw new Error("fetch refused: non-public address");
      signal.throwIfAborted();
      const target = new URL(url);
      target.hostname = isIP(address) === 6 ? `[${address}]` : address;
      headers.set("host", url.host);
      const response = await fetch(target, {
        method,
        headers,
        body,
        redirect: "manual",
        signal,
        ...(url.protocol === "https:" && !isIP(host) ? { tls: { serverName: host } } : {}),
      });
      const location = response.headers.get("location");
      if (!location || ![301, 302, 303, 307, 308].includes(response.status)) {
        const bytes = await read(response, opts.maxBytes ?? 10 * 1024 * 1024);
        return { status: response.status, headers: response.headers, body: bytes, url: url.href };
      }
      await response.body?.cancel();
      if (!(hop < (opts.maxRedirects ?? 3))) throw new Error("fetch refused: redirect limit");
      const next = new URL(location, url);
      if (next.origin !== url.origin) headers = new Headers();
      url = next;
      if (response.status !== 307 && response.status !== 308) {
        method = "GET";
        body = null;
      }
    }
  }
  return Promise.race([run(), deadline]);
}
