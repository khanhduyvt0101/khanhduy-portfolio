import { expect, test } from "vitest";
import { workerConfig } from "~/scripts/lib/worker-config.ts";

// The client package's wrangler.jsonc shape: static assets only, production and preview sections.
const base = {
  assets: { directory: "./dist", not_found_handling: "single-page-application" },
  env: { production: { name: "unused", routes: [] }, preview: { name: "unused" } },
};

test("the signed-in app deploys as <id>-app on app.<domain> with its assets and no vars; a preview gets its slot", () => {
  const production = workerConfig(base, { kind: "production" }, "app", "abc1234");
  expect(production).toMatchObject({
    name: "khanhduy-portfolio-app",
    routes: [{ pattern: "app.khanhduy.com", custom_domain: true }],
    assets: base.assets,
    workers_dev: false,
  });
  expect(production.vars).toBeUndefined();
  expect(workerConfig(base, { kind: "preview", slot: "staging" }, "app", "abc1234")).toMatchObject({
    name: "khanhduy-portfolio-app-staging",
    routes: [{ pattern: "staging-app.khanhduy.com", custom_domain: true }],
  });
});
