/**
 * Essential flow (tracking.md rule 1): telemetry leaves only the production Worker on the production origin. The root
 * loader hands the browser an ingest config only in production with a key and host; the kit resolver drops anything
 * sent from another page origin (previews, workers.dev, localhost) even with a production config.
 */
import { hostsFor } from "@khanhduy-portfolio/util/hosts";
import { resolveKitWatch } from "@kit/watch/kit/config";
import { expect, test } from "vitest";
import { type PublicConfigEnv, publicConfig } from "~/lib/public-config.ts";

const loader = (values: Partial<PublicConfigEnv>) =>
  publicConfig({ APP_ENV: "production", APP_RELEASE: "test", WEBSITE_URL: "https://www.khanhduy.com", ...values });

test("the root loader gives the browser an ingest config in production only", () => {
  const ingest = { WATCH_HOST: "https://ingest.example.test", WATCH_KEY: "pk_test" };
  expect(loader(ingest).watch).toEqual({ key: "pk_test", host: "https://ingest.example.test" });
  expect(loader({ ...ingest, WATCH_PROXY: "1", WATCH_PROXY_SECRET: "s" }).watch?.host).toBe(
    "https://www.khanhduy.com/k",
  );
  for (const values of [
    { APP_ENV: "preview" },
    { APP_ENV: "development" },
    { APP_ENV: "test" },
    { APP_ENV: "production", WATCH_KEY: "" },
    { APP_ENV: "production", WATCH_HOST: "" },
  ])
    expect(loader({ ...ingest, ...values }).watch).toBeNull();
});

test("a production config sends nothing from a non-production page origin", () => {
  const production = hostsFor({ kind: "production" }).website;
  const at = (origin: string) =>
    resolveKitWatch(
      {
        productId: "khanhduy-portfolio",
        environment: "production",
        host: "https://ingest.example.test",
        key: "pk_test",
      },
      "web",
      { origin, productionOrigins: [production], testRunner: false },
    ).enabled;
  expect(at(production)).toBe(true);
  for (const origin of [
    "https://khanhduy-portfolio-web.khanhduyvt0101.workers.dev",
    "https://staging.khanhduy.com",
    "http://localhost:5173",
    "http://127.0.0.1:8787",
  ])
    expect(at(origin)).toBe(false);
});
