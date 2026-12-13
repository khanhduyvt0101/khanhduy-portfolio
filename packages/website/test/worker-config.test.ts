import { expect, test } from "vitest";
import { withWatchKey, workerConfig } from "~/scripts/lib/worker-config.ts";

test("the watch key is injected at deploy into production only, and a host without a key stops the deploy", () => {
  const production = { vars: { WATCH_HOST: "https://ingest.example", WATCH_KEY: "" } };
  expect(withWatchKey(production, "pk_live")).toMatchObject({ vars: { WATCH_KEY: "pk_live" } });
  expect(() => withWatchKey(production, undefined)).toThrow(/WATCH_KEY/);
  expect(withWatchKey({ vars: { APP_ENV: "preview" } }, "pk_live")).toEqual({ vars: { APP_ENV: "preview" } });
});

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
