// The public-web egress of a boxed session (standard `security.md` rule 15): only CONNECT to a DNS name the job lists,
// on 443, resolved by the endpoint to a public IPv4 address it checked. These are the attack paths: an IP literal, a
// name that resolves inside (rebinding onto the host's services), another port, plain HTTP proxying, a name the job
// does not list; and the one allowed path tunnels bytes both ways.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { egressEnv, hostAllowed, publicIPv4, startEgress, validHost } from "./src/sandbox/egress.ts";

const dir = mkdtempSync(join(tmpdir(), "kit-egress-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("names, addresses and globs the endpoint accepts", () => {
  for (const h of ["example.com", "a.b-c.example.org", "xn--bcher-kva.de"]) expect(validHost(h)).toBe(true);
  for (const h of [
    "127.0.0.1",
    "2130706433",
    "0x7f.0.0.1",
    "0177.0.0.1",
    "[::1]",
    "localhost",
    "a..b.com",
    "x.c0m",
    "",
  ])
    expect(validHost(h)).toBe(false);
  for (const a of ["8.8.8.8", "93.184.216.34", "1.1.1.1"]) expect(publicIPv4(a)).toBe(true);
  for (const a of [
    "127.0.0.1",
    "10.1.2.3",
    "172.20.0.1",
    "192.168.1.1",
    "100.101.102.103", // tailnet / CGNAT
    "169.254.169.254", // cloud metadata
    "0.0.0.0",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "not-an-ip",
  ])
    expect(publicIPv4(a)).toBe(false);
  expect(publicIPv4("8.8.8.8", ["8.8.8.0/24"])).toBe(false); // host deny list
  expect(publicIPv4("8.8.8.8", [], ["8.8.8.8"])).toBe(false); // this machine's own address
  expect(hostAllowed("api.example.com", ["*.example.com"])).toBe(true);
  expect(hostAllowed("example.com", ["*.example.com"])).toBe(false);
  expect(hostAllowed("evil-example.com", ["*.example.com"])).toBe(false);
  expect(hostAllowed("anything.org", ["*"])).toBe(true);
  expect(hostAllowed("example.com.evil.org", ["example.com"])).toBe(false);
  expect(egressEnv()).not.toHaveProperty("HTTP_PROXY"); // CONNECT only: plain http never goes out
});

/** Send one request head over the endpoint's unix socket; the first answer chunk (and the socket for more). */
async function ask(sock: string, head: string, then?: string): Promise<{ first: string; rest: string }> {
  const chunks: string[] = [];
  let done: () => void = () => {};
  const closed = new Promise<void>((r) => {
    done = r;
  });
  const s = await Bun.connect({
    unix: sock,
    socket: {
      data: (_s, d) => {
        chunks.push(new TextDecoder().decode(d));
      },
      close: () => done(),
      error: () => done(),
    },
  });
  s.write(head);
  if (then) {
    await Bun.sleep(150);
    s.write(then);
  }
  await Promise.race([closed, Bun.sleep(400)]);
  s.end();
  const all = chunks.join("");
  const cut = all.indexOf("\r\n\r\n");
  return { first: cut < 0 ? all : all.slice(0, cut), rest: cut < 0 ? "" : all.slice(cut + 4) };
}

test("the endpoint refuses every way around the job's hosts, and tunnels the allowed one", async () => {
  // an echo server standing in for a public TLS host (dialled through the test-only `dial`)
  const echo = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data: (s, d) => void s.write(`echo:${new TextDecoder().decode(d)}`) },
  });
  const names: Record<string, string[]> = {
    "good.example.com": ["93.184.216.34"],
    "rebind.example.com": ["93.184.216.34", "127.0.0.1"],
    "inside.example.com": ["10.0.0.5"],
  };
  const sock = join(dir, "egress.sock");
  const e = startEgress(
    sock,
    { hosts: ["*.example.com"] },
    async (h) => names[h] ?? [],
    () => ({ hostname: "127.0.0.1", port: echo.port }),
  );
  try {
    const status = async (head: string) => (await ask(sock, head)).first.split("\r\n")[0];
    expect(await status("CONNECT 127.0.0.1:443 HTTP/1.1\r\n\r\n")).toContain("403");
    expect(await status("CONNECT good.example.com:80 HTTP/1.1\r\n\r\n")).toContain("403");
    expect(await status("CONNECT other.org:443 HTTP/1.1\r\n\r\n")).toContain("403");
    expect(await status("CONNECT rebind.example.com:443 HTTP/1.1\r\n\r\n")).toContain("403");
    expect(await status("CONNECT inside.example.com:443 HTTP/1.1\r\n\r\n")).toContain("403");
    expect(await status("GET http://good.example.com/ HTTP/1.1\r\nhost: good.example.com\r\n\r\n")).toContain("405");
    expect(e.stats.connections).toBe(2); // the two that reached a lookup count as attempts (rebind, inside)
    expect(e.stats.denied).toBe(6);
    const ok = await ask(sock, "CONNECT good.example.com:443 HTTP/1.1\r\nhost: good.example.com\r\n\r\n", "hello");
    expect(ok.first).toBe("HTTP/1.1 200 Connection established");
    expect(ok.rest).toBe("echo:hello");
    // bytes sent together with the request head are charged and forwarded after the 200, in order
    const early = await ask(sock, "CONNECT good.example.com:443 HTTP/1.1\r\n\r\nearly");
    expect(early.rest).toBe("echo:early");
    expect(e.stats.connections).toBe(4);
    expect(e.stats.hosts).toEqual(["good.example.com"]);
    // a session-wide cap: once reached, nothing more is dialled
    const capped = startEgress(
      join(dir, "capped.sock"),
      { hosts: ["*"], maxConnections: 1 },
      async () => ["93.184.216.34"],
      () => ({
        hostname: "127.0.0.1",
        port: echo.port,
      }),
    );
    try {
      expect((await ask(join(dir, "capped.sock"), "CONNECT a.example.com:443 HTTP/1.1\r\n\r\n")).first).toContain(
        "200",
      );
      expect((await ask(join(dir, "capped.sock"), "CONNECT a.example.com:443 HTTP/1.1\r\n\r\n")).first).toContain(
        "429",
      );
    } finally {
      capped.stop();
    }
    expect(() => startEgress(join(dir, "bad.sock"), { hosts: ["*"], deny: ["10.0.0.0"] })).toThrow("not an IPv4 CIDR");
  } finally {
    e.stop();
    echo.stop(true);
  }
});
