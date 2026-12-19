import { describe, expect, test } from "bun:test";
import { dohLookup, isLookupError, type ReachDeps, reachStatus } from "./src/release/reach.ts";

// kit release verify / Tier A probe: a host the release just created may be NXDOMAIN in the local resolver's
// negative cache for ~30 min; the status then comes from the public DoH answer, fetched with the real host name.
const nx = () =>
  Promise.reject(Object.assign(new TypeError("getaddrinfo ENOTFOUND new.example.test"), { code: "ENOTFOUND" }));
const doh = (answers: Record<string, { type: number; data: string }[]>) => (url: string) => {
  const u = new URL(url);
  const type = u.searchParams.get("type") ?? "";
  return Promise.resolve(new Response(JSON.stringify({ Status: 0, Answer: answers[type] ?? [] })));
};

describe("release reach", () => {
  test("local answer wins; no DoH, no curl", async () => {
    const calls: string[] = [];
    const deps: ReachDeps = {
      fetch: (u) => (calls.push(u), Promise.resolve(new Response("", { status: 204 }))),
      curlAt: () => {
        throw new Error("no curl");
      },
    };
    expect(await reachStatus("https://api.example.test/health", 1000, deps)).toBe(204);
    expect(calls).toEqual(["https://api.example.test/health"]);
  });

  test("NXDOMAIN locally: DoH address, curl --resolve with the host name and port", async () => {
    const seen: string[] = [];
    const deps: ReachDeps = {
      fetch: (u) =>
        u.startsWith("https://new.")
          ? nx()
          : doh({
              A: [
                { type: 5, data: "x." },
                { type: 1, data: "192.0.2.7" },
              ],
            })(u),
      curlAt: (url, host, port, ip) => (seen.push(`${url} ${host}:${port}:${ip}`), 200),
    };
    expect(await reachStatus("https://new.example.test:8443/health", 1000, deps)).toBe(200);
    expect(seen).toEqual(["https://new.example.test:8443/health new.example.test:8443:192.0.2.7"]);
  });

  test("IPv6-only name: AAAA after an empty A", async () => {
    const deps: ReachDeps = { fetch: doh({ AAAA: [{ type: 28, data: "2001:db8::1" }] }), curlAt: () => 0 };
    expect(await dohLookup("v6.example.test", 1000, deps)).toEqual(["2001:db8::1"]);
  });

  test("a refused connection is not a lookup error: 0 without DoH", async () => {
    let doh = 0;
    const deps: ReachDeps = {
      fetch: (u) =>
        u.includes("dns") || u.includes("resolve")
          ? (doh++, Promise.resolve(new Response("{}")))
          : Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ConnectionRefused" })),
      curlAt: () => 200,
    };
    expect(await reachStatus("https://down.example.test/", 1000, deps)).toBe(0);
    expect(doh).toBe(0);
  });

  test("no public answer either: 0", async () => {
    const deps: ReachDeps = { fetch: (u) => (u.startsWith("https://gone.") ? nx() : doh({})(u)), curlAt: () => 200 };
    expect(await reachStatus("https://gone.example.test/", 1000, deps)).toBe(0);
  });

  test("lookup error shapes", () => {
    expect(isLookupError(Object.assign(new Error("x"), { code: "ENOTFOUND" }))).toBe(true);
    expect(isLookupError(Object.assign(new Error("x"), { code: "EAI_AGAIN" }))).toBe(true);
    expect(isLookupError(new Error("connect ECONNREFUSED 127.0.0.1:1"))).toBe(false);
  });
});
