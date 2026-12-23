import { expect, test } from "bun:test";
import { bingMetrics, gscMetrics } from "./scripts/search.ts";
import {
  analyticsInput,
  backendHealth,
  backendRows,
  bingRowsOf,
  dataBackend,
  gscRowsOf,
  inspectionsOf,
} from "./scripts/search-backend.ts";

// The data backend is opt-in: both env values or nothing, so a half-set host keeps calling the engines.
test("dataBackend needs url and key", () => {
  expect(dataBackend({})).toBeNull();
  expect(dataBackend({ DATA_BACKEND_URL: "https://data.acme.test/" })).toBeNull();
  expect(dataBackend({ DATA_BACKEND_URL: "https://data.acme.test/", DATA_BACKEND_KEY: " k " })).toEqual({
    url: "https://data.acme.test",
    key: "k",
  });
});

const b = { url: "https://data.acme.test", key: "secret-key" };
const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

test("backendRows posts the flat input with the key and returns the rows", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const rows = await backendRows(b, "site.search_analytics", { site: "sc-domain:acme.test" }, async (url, init) => {
    seen.push({ url, init });
    return new Response(JSON.stringify({ ok: true, data: [{ date: "2026-12-01" }], meta: { coverage: "complete" } }));
  });
  expect(rows).toEqual([{ date: "2026-12-01" }]);
  expect(seen[0]?.url).toBe("https://data.acme.test/v1/site.search_analytics");
  expect((seen[0]?.init.headers as Record<string, string> | undefined)?.authorization).toBe("Bearer secret-key");
  expect(JSON.parse(String(seen[0]?.init.body ?? ""))).toEqual({ site: "sc-domain:acme.test" });
});

// One bad second of the backend once cost a product its whole day of rows; a refused call is not repeated.
test("backendRows tries again after no answer, a 5xx or a 429, never after a refusal", async () => {
  const run = async (answers: (number | "down")[]) => {
    let calls = 0;
    const fetchImpl = async () => {
      const a = answers[calls++];
      if (a === "down" || a === undefined) throw new Error("connection refused");
      return new Response(JSON.stringify({ ok: a === 200, data: [{ path: "p" }] }), { status: a });
    };
    const out = await backendRows(b, "site.sitemaps", {}, fetchImpl, [0, 0]).catch((e: Error) => e.message);
    return { calls, out };
  };
  expect(await run([502, "down", 200])).toEqual({ calls: 3, out: [{ path: "p" }] });
  expect(await run([429, 200])).toEqual({ calls: 2, out: [{ path: "p" }] });
  expect(await run([503, 503, 503, 200])).toEqual({ calls: 3, out: expect.stringContaining("HTTP 503") });
  expect(await run(["down", "down", "down"])).toEqual({ calls: 3, out: "connection refused" });
  expect(await run([401, 200])).toEqual({ calls: 1, out: expect.stringContaining("HTTP 401") });
});

// A refused or queued answer must fail the source (a line), never pass as "no data" and never echo the key.
test("backendRows throws on error envelopes and on jobs", async () => {
  const err = backendRows(
    b,
    "site.sitemaps",
    {},
    reply(401, { ok: false, error: { code: "unauthorized", message: "bad key" } }),
  );
  await expect(err).rejects.toThrow("data backend site.sitemaps: HTTP 401 unauthorized: bad key");
  await expect(backendRows(b, "site.sitemaps", {}, reply(502, "<html>"), [])).rejects.toThrow("no envelope");
  const job = backendRows(b, "site.inspect", {}, reply(200, { ok: true, data: [], meta: { coverage: "pending" } }));
  await expect(job).rejects.toThrow("answered a job");
  await expect(err.catch((e: Error) => e.message)).resolves.not.toContain("secret-key");
  const echo = backendRows(
    b,
    "site.sitemaps",
    {},
    reply(400, { ok: false, error: { code: "x", message: "Bearer secret-key" } }),
  );
  await expect(echo.catch((e: Error) => e.message)).resolves.not.toContain("secret-key");
  const lying = backendRows(b, "site.sitemaps", {}, reply(503, { ok: true, data: [{ path: "p" }] }), []);
  await expect(lying).rejects.toThrow("HTTP 503");
  const odd = await backendRows(b, "site.sitemaps", {}, reply(200, { ok: true, data: [null, 3, { path: "p" }] }));
  expect(odd).toEqual([{ path: "p" }]);
});

// Parity: the same day read through the backend gives the same metrics as the direct Search Console / Bing answer.
test("backend rows give the same metrics as the engines' own rows", () => {
  const totals = gscRowsOf([{ date: "2026-12-01", clicks: 3, impressions: 40, ctr: 0.075, position: 7.26 }], ["date"]);
  const pages = gscRowsOf(
    [
      { date: "2026-12-01", page: "https://acme.test/a", clicks: 3, impressions: 30, ctr: 0.1, position: 5 },
      { date: "2026-12-01", page: "https://acme.test/b", clicks: 0, impressions: 10, ctr: 0, position: 12 },
    ],
    ["date", "page"],
  );
  expect(pages[1]?.keys).toEqual(["2026-12-01", "https://acme.test/b"]);
  expect(gscMetrics(totals, pages)).toEqual(
    gscMetrics(
      [{ keys: ["2026-12-01"], clicks: 3, impressions: 40, position: 7.26 }],
      [
        { keys: ["2026-12-01", "https://acme.test/a"], impressions: 30 },
        { keys: ["2026-12-01", "https://acme.test/b"], impressions: 10 },
      ],
    ),
  );
  const direct = [{ Date: `/Date(${Date.parse("2026-12-02T00:00:00Z")})/`, Clicks: 2, Impressions: 9 }];
  expect(bingMetrics(bingRowsOf([{ date: "2026-12-02", clicks: 2, impressions: 9 }]), "2026-12-01")).toEqual(
    bingMetrics(direct, "2026-12-01"),
  );
  expect(
    analyticsInput("google", "sc-domain:acme.test", {
      startDate: "2026-11-01",
      endDate: "2026-11-28",
      dimensions: ["query"],
      rowLimit: 500,
    }),
  ).toEqual({
    engine: "google",
    site: "sc-domain:acme.test",
    since: "2026-11-01",
    until: "2026-11-28",
    dimensions: ["query"],
    fresh: false,
    limit: 500,
  });
});

test("backendHealth turns sitemap errors and fresh inspection problems into health problems", async () => {
  const now = new Date().toISOString();
  const calls: string[] = [];
  const problems = await backendHealth(b, "sc-domain:acme.test", ["https://acme.test/a"], 1, async (url, init) => {
    calls.push(`${url} ${String(init.body)}`);
    return url.endsWith("site.sitemaps")
      ? new Response(
          JSON.stringify({ ok: true, data: [{ path: "https://acme.test/sitemap.xml", errors: 2, warnings: 0 }] }),
        )
      : new Response(
          JSON.stringify({
            ok: true,
            data: [{ url: "https://acme.test/a", robots_state: "DISALLOWED", last_crawl_at: now, coverage_state: "x" }],
          }),
        );
  });
  expect(problems.map((p) => p.kind)).toEqual(["gsc-sitemap", "gsc-robots"]);
  expect(calls[1]).toContain('"urls":["https://acme.test/a"]');
  expect(inspectionsOf([{ url: "u" }])[0]).toEqual({ url: "u" } as never);
});
