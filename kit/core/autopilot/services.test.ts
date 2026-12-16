import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveJob } from "./src/config.ts";
import { servicesLine } from "./src/prompt.ts";
import { resolveCommandAuth, serviceAllowed, startServices } from "./src/sandbox/services.ts";
import type { ServiceSpec } from "./src/types.ts";

// Credentialed services of a boxed session (security.md rule 22): what a session may and may not get through.
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const seen: { path: string; auth: string | null; body: string; extra: string | null }[] = [];
const upstream = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    seen.push({
      path: url.pathname,
      auth: req.headers.get("authorization"),
      body: await req.text(),
      extra: req.headers.get("x-session"),
    });
    if (url.pathname === "/v3/redirect")
      return new Response(null, { status: 302, headers: { location: "https://x.test" } });
    if (url.pathname === "/v3/leak") return new Response(JSON.stringify({ echo: "pw-0123456789abcd" }));
    return new Response(JSON.stringify({ status_code: 20000, cost: 0.02, tasks: [] }), {
      headers: { "content-type": "application/json" },
    });
  },
});
afterAll(() => upstream.stop(true));

const spec = (over: Partial<ServiceSpec> = {}): ServiceSpec => ({
  url: `http://127.0.0.1:${upstream.port}`,
  auth: { basic: ["DFS_LOGIN", "DFS_PASSWORD"] },
  allow: ["POST /v3/labs/*/live", "GET /v3/redirect", "GET /v3/leak"],
  maxRequests: 5,
  maxBodyBytes: 200,
  maxCostUsd: 0.05,
  costField: "cost",
  denyKeys: ["postback_url"],
  ...over,
});
const env = { DFS_LOGIN: "acme", DFS_PASSWORD: "pw-0123456789abcd" };

function serve(s: ServiceSpec, e: Record<string, string> = env, canaries: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "kit-svc-"));
  dirs.push(dir);
  const sock = join(dir, "s.sock");
  const svc = startServices(sock, { dfs: s }, e, Object.create(null), canaries);
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://localhost${path}`, {
      method,
      unix: sock,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    } as RequestInit);
  return { svc, call };
}

describe("service relay", () => {
  test("only allowed endpoints, the runner's credential (never the session's), cost and request caps", async () => {
    const { svc, call } = serve(spec());
    seen.length = 0;
    const ok = await call("POST", "/dfs/v3/labs/keyword_suggestions/live", [{ keyword: "pdf" }], {
      authorization: "Bearer session-token",
      "x-session": "1",
    });
    expect(ok.status).toBe(200);
    expect(seen[0]?.auth).toBe(`Basic ${Buffer.from("acme:pw-0123456789abcd").toString("base64")}`);
    expect(seen[0]?.extra).toBeNull(); // no session header is passed on
    expect((await call("POST", "/dfs/v3/serp/task_post", [{}])).status).toBe(403); // not listed
    expect((await call("POST", "/dfs/v3/labs/../live", [{}])).status).toBe(403);
    expect((await call("POST", "/dfs/v3/labs/a/live?x=1", [{}])).status).toBe(403); // no query string
    expect((await call("POST", "/other/v3/labs/a/live", [{}])).status).toBe(404); // not a service of the job
    // a callback that would send the results elsewhere, anywhere in the body
    expect((await call("POST", "/dfs/v3/labs/a/live", [{ x: { PostBack_URL: "https://evil.test" } }])).status).toBe(
      403,
    );
    expect((await call("POST", "/dfs/v3/labs/a/live", "not json")).status).toBe(400);
    expect((await call("POST", "/dfs/v3/labs/a/live", [{ k: "x".repeat(300) }])).status).toBe(413);
    // cost: 0.02 per call, cap 0.05 -> the 4th call is refused
    await call("POST", "/dfs/v3/labs/a/live", [{}]);
    await call("POST", "/dfs/v3/labs/a/live", [{}]);
    const capped = await call("POST", "/dfs/v3/labs/a/live", [{}]);
    expect(capped.status).toBe(403);
    expect(await capped.text()).toContain("cost cap");
    expect(svc.stats.dfs?.requests).toBe(3);
    expect(svc.stats.dfs?.cost).toBeCloseTo(0.06);
    svc.stop();
  });

  test("redirects are not followed, the runner's secrets are redacted from answers, no credential = 503", async () => {
    const { svc, call } = serve(spec({ maxCostUsd: undefined }));
    expect((await call("GET", "/dfs/v3/redirect")).status).toBe(502);
    expect(await (await call("GET", "/dfs/v3/leak")).text()).not.toContain("pw-0123456789abcd");
    svc.stop();
    const none = serve(spec(), {});
    expect((await none.call("POST", "/dfs/v3/labs/a/live", [{}])).status).toBe(503);
    none.svc.stop();
    const r = serve(spec({ maxRequests: 1, maxCostUsd: undefined }));
    await r.call("GET", "/dfs/v3/leak");
    expect((await r.call("GET", "/dfs/v3/leak")).status).toBe(403); // request cap
    r.svc.stop();
  });

  test("a credential from a runner command: read once before the session, never in the box's environment", async () => {
    const r = await resolveCommandAuth(
      { dfs: spec({ auth: { header: "authorization", command: "print-auth" }, maxCostUsd: undefined }) },
      {},
      async (cmd) => ({ code: cmd === "print-auth" ? 0 : 1, stdout: "Basic c2VjcmV0LXZhbHVlLTEy\n" }),
    );
    const { svc, call } = serve(r.specs.dfs as ServiceSpec, r.env as Record<string, string>);
    seen.length = 0;
    expect((await call("GET", "/dfs/v3/leak")).status).toBe(200);
    expect(seen[0]?.auth).toBe("Basic c2VjcmV0LXZhbHVlLTEy");
    svc.stop();
    const failed = await resolveCommandAuth(
      { dfs: spec({ auth: { header: "authorization", command: "x" } }) },
      {},
      async () => ({
        code: 1,
        stdout: "",
      }),
    );
    expect(Object.keys(failed.env)).toEqual([]); // no value: the service answers 503
  });

  test("canaries and credentials never leave in a request; an answer without its cost closes the service", async () => {
    const { svc, call } = serve(spec({ maxCostUsd: undefined }), env, ["CANARY-77"]);
    expect((await call("POST", "/dfs/v3/labs/a/live", [{ k: "\u0043ANARY-77" }])).status).toBe(403);
    expect((await call("POST", "/dfs/v3/labs/CANARY-77/live", [{}])).status).toBe(403);
    expect(svc.stats.dfs?.canary).toBe(true);
    expect((await call("POST", "/dfs/v3/labs/a/live", [{ k: "pw-0123456789abcd" }])).status).toBe(403);
    // the vendor echoes the credential: withheld
    expect((await call("GET", "/dfs/v3/leak")).status).toBe(502);
    // that answer had no cost field: no more calls this run
    const after = await call("POST", "/dfs/v3/labs/a/live", [{}]);
    expect(await after.text()).toContain("cost is unknown");
    expect(svc.stats.dfs?.uncertain).toBe(true);
    svc.stop();
  });

  test("path matching and config checks", () => {
    expect(serviceAllowed(["POST /v3/a/*/live"], "POST", "/v3/a/b_c-1/live")).toBe(true);
    expect(serviceAllowed(["POST /v3/a/*/live"], "POST", "/v3/a/b.c/live")).toBe(false);
    expect(serviceAllowed(["POST /v3/a/*/live"], "GET", "/v3/a/b/live")).toBe(false);
    expect(serviceAllowed(["POST /v3/a/*/live"], "POST", "/v3/a/b/live/x")).toBe(false);
    const job = (services: unknown) => () =>
      resolveJob({ id: "k", kind: "keywords", sandbox: { services: services as Record<string, ServiceSpec> } });
    const good = { url: "https://api.acme.test", auth: { bearer: "ACME_TOKEN" }, allow: ["GET /v1/x"] };
    expect(job({ acme: good })().sandbox.services.acme?.url).toBe("https://api.acme.test");
    expect(job({ acme: { ...good, url: "http://api.acme.test" } })).toThrow(/https/);
    expect(job({ acme: { ...good, auth: { bearer: "lower" } } })).toThrow(/auth/);
    expect(job({ acme: { ...good, allow: ["GET /v1/../x"] } })).toThrow(/allow entry/);
    expect(job({ acme: { ...good, maxCostUsd: 1 } })).toThrow(/costField/);
    expect(resolveJob({ id: "k", kind: "keywords" }).sandbox.services).toEqual({});
    // the session is told the URL variable and the endpoints, never the credential
    const line = servicesLine(job({ acme: good })());
    expect(line).toContain("acme: $KIT_SERVICE_ACME_URL + GET /v1/x");
    expect(line).not.toContain("ACME_TOKEN");
    expect(servicesLine(resolveJob({ id: "k", kind: "keywords" }))).toBe("");
  });
});
