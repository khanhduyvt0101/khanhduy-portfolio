import { expect, test } from "vitest";
import { apexRedirect, withSecurityHeaders } from "~/workers/app.ts";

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
});
