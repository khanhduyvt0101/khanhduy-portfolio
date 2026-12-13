import { expect, test } from "vitest";
import { workerConfig } from "~/scripts/lib/worker-config.ts";

// The website package's wrangler shape: production and preview sections, vars with the site origin.
const base = {
  env: {
    production: { name: "unused", routes: [], vars: { APP_ENV: "production", WEBSITE_URL: "" } },
    preview: { name: "unused", vars: { APP_ENV: "preview", WEBSITE_URL: "" } },
  },
};

test("production serves www (canonical) and the apex; a preview gets its slot domain or workers.dev, never both", () => {
  expect(workerConfig(base, { kind: "production" }, "website", "abc1234")).toMatchObject({
    name: "khanhduy-portfolio-web",
    routes: [
      { pattern: "www.khanhduy.com", custom_domain: true },
      { pattern: "khanhduy.com", custom_domain: true },
    ],
    workers_dev: false,
    vars: { WEBSITE_URL: "https://www.khanhduy.com", APP_RELEASE: "abc1234" },
  });
  expect(workerConfig(base, { kind: "preview", slot: "pilot" }, "website", "abc1234")).toMatchObject({
    name: "khanhduy-portfolio-web-pilot",
    routes: [{ pattern: "pilot.khanhduy.com", custom_domain: true }],
    workers_dev: false,
  });
  expect(workerConfig(base, { kind: "preview", slot: "pilot" }, "website", "abc1234", "acme")).toMatchObject({
    name: "khanhduy-portfolio-web-pilot",
    routes: [],
    workers_dev: true,
    vars: { WEBSITE_URL: "https://khanhduy-portfolio-web-pilot.acme.workers.dev" },
  });
});
