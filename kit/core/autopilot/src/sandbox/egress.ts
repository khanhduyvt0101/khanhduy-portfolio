// The public-web egress of a sandboxed session (standard `security.md` rule 15): the box has its own network namespace
// with loopback only; a bridge inside forwards 127.0.0.1:<EGRESS_PORT> to a unix socket only this box sees, and this
// endpoint (run by the runner, outside the box) answers HTTP CONNECT for `<name>:443` when the name matches the job's
// `sandbox.hosts`. It resolves the name itself and connects only to a public IPv4 address it checked (never a private,
// loopback, link-local, tailnet/CGNAT, reserved, multicast or one of this machine's own addresses), so the box can
// neither reach the host's services nor rebind a name onto them. TLS stays end to end: no credential is ever added on
// this path (credentialed APIs go through the relay's services). No plain-HTTP proxying, no IP literals, no other port.

import { promises as dns } from "node:dns";
import { chmodSync } from "node:fs";
import { networkInterfaces } from "node:os";
import type { Socket } from "bun";

/** The port the box's bridge listens on for the egress endpoint (the model relay is MODEL_PORT). */
export const EGRESS_PORT = 41101;
/** Where the endpoint's socket appears inside the box. */
export const BOX_EGRESS_SOCK = "/run/kit-sandbox/egress.sock";

export interface EgressPolicy {
  /** host name globs the session may reach on 443: `*` = any public name, `*.example.com`, `example.com` */
  hosts: string[];
  /** per session: tunnels opened, bytes both ways, tunnels at once */
  maxConnections?: number;
  maxBytes?: number;
  maxOpen?: number;
  /** extra IPv4 CIDRs never reached (host `KIT_SANDBOX_EGRESS_DENY`), besides the built-in list and own addresses */
  deny?: string[];
}

export interface EgressStats {
  connections: number;
  denied: number;
  bytes: number;
  /** names reached (first 50), for the run file */
  hosts: string[];
}

export interface Egress {
  stop(): void;
  stats: EgressStats;
}

/** IPv4 ranges a box never reaches (RFC 6890 special-purpose + tailnet/CGNAT + multicast/reserved). */
const SPECIAL = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
];

function ip4(a: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((x) => x > 255)) return null;
  return (((p[0] as number) << 24) | ((p[1] as number) << 16) | ((p[2] as number) << 8) | (p[3] as number)) >>> 0;
}

function inCidr(ip: number, cidr: string): boolean {
  const [base = "", bits = "32"] = cidr.split("/");
  const b = ip4(base);
  const n = Number(bits);
  if (b === null || !(n >= 0 && n <= 32)) return false;
  const mask = n === 0 ? 0 : (0xffffffff << (32 - n)) >>> 0;
  return (ip & mask) === (b & mask);
}

/** This machine's own IPv4 addresses (a box must not reach a service that trusts the fleet by source address). */
export function ownAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4")
    .map((i) => (i as { address: string }).address);
}

/** May a box connect to this IPv4 address? */
export function publicIPv4(addr: string, deny: string[] = [], own: string[] = []): boolean {
  const ip = ip4(addr);
  if (ip === null) return false;
  if (own.includes(addr)) return false;
  return ![...SPECIAL, ...deny].some((c) => inCidr(ip, c));
}

/**
 * A host name the endpoint accepts: a dotted DNS name with an alphabetic top-level label, no IP literal in any form
 * (dotted, decimal, hex, octal, IPv6), at most 253 characters.
 */
export function validHost(host: string): boolean {
  if (host.length > 253 || !host.includes(".")) return false;
  const labels = host.toLowerCase().split(".");
  if (labels.some((l) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return false;
  return /^[a-z]{2,63}$/.test(labels.at(-1) ?? "");
}

/** Does the name match one of the job's globs (`*`, `*.domain`, exact)? Checked before the name is resolved. */
export function hostAllowed(host: string, globs: readonly string[]): boolean {
  const h = host.toLowerCase();
  return globs.some((g) => {
    const x = g.toLowerCase().trim();
    if (x === "*") return true;
    if (x.startsWith("*.")) return h.endsWith(x.slice(1)) && h.length > x.length - 1;
    return h === x;
  });
}

type Resolve = (host: string) => Promise<string[]>;
const lookup: Resolve = async (host) =>
  (await dns.lookup(host, { all: true, family: 4, verbatim: true })).map((a) => a.address);

/** Bytes for one side, written in order; the rest waits for that side to drain (at most MAX_QUEUED: then `over`). */
class Pipe {
  private queue: Uint8Array[] = [];
  private queued = 0;
  private ending = false;
  constructor(
    private to: () => Socket<unknown> | null,
    private over: () => void,
  ) {}
  push(d: Uint8Array) {
    this.queue.push(new Uint8Array(d));
    this.queued += d.byteLength;
    this.flush();
    if (this.queued > MAX_QUEUED || this.queue.length > MAX_CHUNKS) this.over();
  }
  end() {
    this.ending = true;
    this.flush();
  }
  flush() {
    const sock = this.to();
    if (!sock) return;
    while (this.queue.length) {
      const head = this.queue[0] as Uint8Array;
      const n = Math.max(0, sock.write(head));
      this.queued -= n;
      if (n < head.byteLength) {
        this.queue[0] = head.subarray(n);
        return;
      }
      this.queue.shift();
    }
    if (this.ending) sock.end();
  }
}

/** Bytes one direction of a tunnel may hold for a slow reader before the tunnel is cut (runner memory). */
const MAX_QUEUED = 4 * 1024 * 1024;
const MAX_CHUNKS = 4096;
/** Name lookups at once per session (a lookup outlives a client that hung up, up to LOOKUP_MS). */
const MAX_LOOKUPS = 16;
/** Bytes a client may send before its tunnel is up. */
const MAX_EARLY = 64 * 1024;
/** Clients at once, seconds for a request head, a name lookup, a dial, and an idle tunnel. */
const MAX_CLIENTS = 64;
const HEAD_S = 10;
const LOOKUP_MS = 5000;
const DIAL_MS = 10_000;
const IDLE_S = 120;

/** Where the request head ends (index of the blank line's CR LF CR LF), or -1. */
function headEnd(b: Uint8Array): number {
  for (let i = 0; i + 3 < b.byteLength; i++)
    if (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) return i;
  return -1;
}

type Side = {
  head: Uint8Array;
  state: "head" | "wait" | "open" | "closed";
  up: Socket<undefined> | null;
  toUp: Pipe;
  toClient: Pipe;
  /** bytes sent with or after the request head before the tunnel is up (charged, forwarded in order) */
  early: Uint8Array[];
  earlyBytes: number;
  /** holds one of the `open` slots (released once) */
  slot: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};

/**
 * Serve the egress endpoint on `sock` (0666: the box's uid is not known before it starts; the socket's directory is
 * the runner's own and is bound only into this box). One endpoint per session. Everything is bounded: clients at
 * once, the request head (size and time), the lookup and the dial (time), each direction's queue (bytes), idle
 * tunnels, and per session the tunnels tried, at once and the bytes; `stop()` cuts every socket.
 */
export function startEgress(
  sock: string,
  policy: EgressPolicy,
  resolve: Resolve = lookup,
  /** tests only: where a checked address is dialled (default: the address itself on 443) */
  dial: (addr: string) => { hostname: string; port: number } = (addr) => ({ hostname: addr, port: 443 }),
): Egress {
  for (const c of policy.deny ?? [])
    if (
      !/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(c) ||
      ip4(c.split("/")[0] ?? "") === null ||
      Number(c.split("/")[1]) > 32
    )
      throw new Error(`egress deny entry ${JSON.stringify(c)} is not an IPv4 CIDR`);
  const stats: EgressStats = { connections: 0, denied: 0, bytes: 0, hosts: [] };
  const maxConnections = policy.maxConnections ?? 500;
  const maxBytes = policy.maxBytes ?? 512 * 1024 * 1024;
  const maxOpen = policy.maxOpen ?? 16;
  let open = 0;
  let lookups = 0;
  let stopped = false;
  const clients = new Set<Socket<Side>>();
  /** upstream sockets still open (stop() cuts them too, also after their client is gone) */
  const ups = new Set<Socket<undefined>>();
  const release = (side: Side) => {
    if (side.slot) {
      side.slot = false;
      open -= 1;
    }
  };
  const cut = (s: Socket<Side>) => {
    const side = s.data;
    side.state = "closed";
    if (side.timer) clearTimeout(side.timer);
    side.timer = null;
    release(side);
    side.up?.terminate();
    s.terminate();
  };
  const refuse = (s: Socket<Side>, status: string, why: string) => {
    stats.denied += 1;
    const side = s.data;
    side.state = "closed";
    if (side.timer) clearTimeout(side.timer);
    release(side);
    s.write(`HTTP/1.1 ${status}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nkit egress: ${why}\n`);
    s.end();
  };
  const charge = (n: number) => {
    stats.bytes += n;
    return stats.bytes <= maxBytes;
  };
  const tunnel = async (s: Socket<Side>, line: string) => {
    const side = s.data;
    const m = /^CONNECT ([^\s:]+):(\d+) HTTP\/1\.[01]$/.exec(line);
    if (!m) return refuse(s, "405 Method Not Allowed", "only CONNECT <name>:443");
    const host = (m[1] ?? "").toLowerCase();
    if (m[2] !== "443") return refuse(s, "403 Forbidden", "port 443 only");
    if (!validHost(host)) return refuse(s, "403 Forbidden", "a DNS name is required (no IP literal)");
    if (!hostAllowed(host, policy.hosts)) return refuse(s, "403 Forbidden", `${host} is not in this job's hosts`);
    // capacity is taken before the lookup (an attempt counts whether or not it connects)
    if (stats.connections >= maxConnections) return refuse(s, "429 Too Many Requests", "connection cap reached");
    if (open >= maxOpen) return refuse(s, "429 Too Many Requests", "too many tunnels at once");
    if (lookups >= MAX_LOOKUPS) return refuse(s, "429 Too Many Requests", "too many lookups at once");
    stats.connections += 1;
    open += 1;
    side.slot = true;
    let addrs: string[];
    let timer: ReturnType<typeof setTimeout> | undefined;
    lookups += 1;
    try {
      addrs = await Promise.race([
        resolve(host),
        new Promise<never>((_, no) => {
          timer = setTimeout(() => no(new Error("lookup timeout")), LOOKUP_MS);
        }),
      ]);
    } catch {
      return refuse(s, "502 Bad Gateway", `${host} does not resolve`);
    } finally {
      lookups -= 1;
      clearTimeout(timer);
    }
    if (side.state === "closed" || stopped) return release(side);
    // every address must be public (a name that also points inside is refused whole); the checked one is dialled.
    // This machine's addresses are read now (an address added during the session counts too).
    const own = ownAddresses();
    if (!addrs.length || addrs.some((a) => !publicIPv4(a, policy.deny, own)))
      return refuse(s, "403 Forbidden", `${host} resolves to a private or reserved address`);
    if (stats.hosts.length < 50 && !stats.hosts.includes(host)) stats.hosts.push(host);
    let late = false;
    const dialTimer = setTimeout(() => {
      late = true;
      if (side.state === "wait") refuse(s, "504 Gateway Timeout", `${host} did not answer in time`);
    }, DIAL_MS);
    Bun.connect({
      ...dial(addrs[0] as string),
      socket: {
        data: (_u, d) => {
          if (charge(d.byteLength)) side.toClient.push(d);
          else cut(s);
        },
        drain: () => side.toUp.flush(),
        close: (u) => {
          ups.delete(u);
          release(side);
          side.toClient.end();
        },
        error: (u) => {
          ups.delete(u);
          release(side);
          side.toClient.end();
        },
      },
    }).then(
      (up) => {
        clearTimeout(dialTimer);
        if (late || side.state === "closed" || stopped) {
          up.terminate(); // the client is gone or timed out: a late dial is closed at once
          return release(side);
        }
        ups.add(up);
        side.up = up;
        up.timeout(IDLE_S);
        side.state = "open";
        s.write("HTTP/1.1 200 Connection established\r\n\r\n");
        for (const b of side.early) side.toUp.push(b);
        side.early = [];
        side.toUp.flush();
      },
      () => {
        clearTimeout(dialTimer);
        if (!late) refuse(s, "502 Bad Gateway", `${host} did not answer`);
        else release(side);
      },
    );
  };
  const server = Bun.listen<Side>({
    unix: sock,
    socket: {
      open(s) {
        const side: Side = {
          head: new Uint8Array(0),
          state: "head",
          up: null,
          toUp: new Pipe(
            () => side.up,
            () => cut(s),
          ),
          toClient: new Pipe(
            () => s,
            () => cut(s),
          ),
          early: [],
          earlyBytes: 0,
          slot: false,
          timer: null,
        };
        s.data = side;
        if (stopped || clients.size >= MAX_CLIENTS) {
          side.state = "closed";
          s.terminate();
          return;
        }
        clients.add(s);
        s.timeout(IDLE_S);
        side.timer = setTimeout(() => {
          if (side.state === "head") refuse(s, "408 Request Timeout", "no request head in time");
        }, HEAD_S * 1000);
      },
      data(s, d) {
        const side = s.data;
        if (side.state === "closed") return;
        if (!charge(d.byteLength)) return cut(s);
        if (side.state === "open") return side.toUp.push(d);
        if (side.state === "wait") {
          side.early.push(new Uint8Array(d));
          side.earlyBytes += d.byteLength;
          if (side.earlyBytes > MAX_EARLY) cut(s);
          return;
        }
        const buf = new Uint8Array(side.head.byteLength + d.byteLength);
        buf.set(side.head);
        buf.set(d, side.head.byteLength);
        const end = headEnd(buf);
        if (end > 8192 || (end < 0 && buf.byteLength > 8192))
          return refuse(s, "431 Request Header Fields Too Large", "request head too long");
        if (end < 0) {
          side.head = buf;
          return;
        }
        side.head = new Uint8Array(0);
        side.state = "wait";
        if (side.timer) clearTimeout(side.timer);
        side.timer = null;
        if (end + 4 < buf.byteLength) {
          side.early.push(buf.slice(end + 4));
          side.earlyBytes += buf.byteLength - end - 4;
          if (side.earlyBytes > MAX_EARLY) return cut(s);
        }
        const head = new TextDecoder().decode(buf.subarray(0, end));
        void tunnel(s, head.split("\r\n")[0] ?? "");
      },
      drain: (s) => s.data.toClient.flush(),
      timeout: (s) => cut(s),
      close: (s) => {
        clients.delete(s);
        const side = s.data;
        if (side.timer) clearTimeout(side.timer);
        side.state = "closed";
        side.toUp.end();
        if (!side.up) release(side);
      },
      error: (s) => {
        clients.delete(s);
        cut(s);
      },
    },
  });
  chmodSync(sock, 0o666);
  return {
    stop: () => {
      stopped = true;
      for (const s of clients) cut(s);
      for (const u of ups) u.terminate();
      clients.clear();
      ups.clear();
      server.stop(true);
    },
    stats,
  };
}

/** The variables a session's tools read to use the endpoint (CONNECT only: no `HTTP_PROXY`, plain http stays off). */
export function egressEnv(): Record<string, string> {
  const url = `http://127.0.0.1:${EGRESS_PORT}`;
  return {
    HTTPS_PROXY: url,
    https_proxy: url,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  };
}
