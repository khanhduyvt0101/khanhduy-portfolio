import { expect, test } from "vitest";
import { apexRedirect, contentSecurityPolicy, withSecurityHeaders } from "~/workers/app.ts";

/** Essential flow: every old URL keeps working: apex and /index.html redirect to the canonical www page. */
test("the apex answers 308 to the same path and query on www", () => {
  const response = apexRedirect(new Request("https://khanhduy.com/llms.txt?x=1"));
  expect(response?.status).toBe(308);
  expect(response?.headers.get("location")).toBe("https://www.khanhduy.com/llms.txt?x=1");
  expect(apexRedirect(new Request("https://www.khanhduy.com/"))).toBeNull();
});

test("old static-export paths answer 308 with a relative Location, as on Pages", () => {
  const index = apexRedirect(new Request("https://www.khanhduy.com/index.html?a=1"));
  expect(index?.status).toBe(308);
  expect(index?.headers.get("location")).toBe("/?a=1");
  // The GA4 frame is gone (watch is the only analytics): its old path is a plain 404 page, not a redirect.
  expect(apexRedirect(new Request("https://www.khanhduy.com/analytics-frame.html"))).toBeNull();
});

test("Worker responses carry the security headers; only production is indexable", () => {
  const page = () => new Response("<html>", { headers: { "content-type": "text/html; charset=utf-8" } });
  const production = withSecurityHeaders(page(), { APP_ENV: "production" });
  expect(production.headers.get("strict-transport-security")).toBe("max-age=31536000");
  expect(production.headers.get("x-content-type-options")).toBe("nosniff");
  expect(production.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
  expect(production.headers.get("x-robots-tag")).toBeNull();
  expect(withSecurityHeaders(page(), { APP_ENV: "preview" }).headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(production.headers.get("x-frame-options")).toBe("DENY");
  expect(production.headers.get("permissions-policy")).toContain("camera=()");
  const csp = production.headers.get("content-security-policy") ?? "";
  for (const directive of [
    "default-src 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "media-src 'self' blob:",
  ])
    expect(csp).toContain(directive);
});

test("the CSP lets the page reach the watch ingest from production only", () => {
  const connect = (env: { APP_ENV?: string; WATCH_HOST?: string }) =>
    contentSecurityPolicy(env)
      .split("; ")
      .find((d) => d.startsWith("connect-src"));
  expect(connect({ APP_ENV: "production", WATCH_HOST: "https://ingest.example.test/" })).toBe(
    "connect-src 'self' data: blob: https://ingest.example.test",
  );
  for (const env of [
    { APP_ENV: "preview", WATCH_HOST: "https://ingest.example.test" },
    { APP_ENV: "development", WATCH_HOST: "https://ingest.example.test" },
    { APP_ENV: "production" },
    { APP_ENV: "production", WATCH_HOST: "not a url" },
    { APP_ENV: "production", WATCH_HOST: "http://ingest.example.test" },
  ])
    expect(connect(env)).toBe("connect-src 'self' data: blob:");
  const redirect = apexRedirect(new Request("https://khanhduy.com/"));
  expect(redirect?.headers.get("x-frame-options")).toBe("DENY");
});
