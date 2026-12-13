import { proxyHost } from "@kit/watch/kit/proxy";

/** Public values the root loader hands to the browser. Nothing here may be a secret. */
export interface PublicConfig {
  environment: string;
  release: string;
  /** Origin this deployment calls canonical (production: https://www.khanhduy.com). */
  siteUrl: string;
  /** watch ingest (public, write-only key); null when telemetry is off. */
  watch: { key: string; host: string } | null;
}

/** The Worker vars the public config is built from (`wrangler.jsonc`, `WATCH_PROXY_SECRET` a secret). */
export interface PublicConfigEnv {
  APP_ENV: string;
  APP_RELEASE: string;
  WEBSITE_URL: string;
  WATCH_HOST?: string;
  WATCH_KEY?: string;
  WATCH_PROXY?: string;
  WATCH_PROXY_SECRET?: string;
}

/** The root loader's config: the watch ingest goes to the browser in production only (tracking.md rule 1). */
export function publicConfig(env: PublicConfigEnv): PublicConfig {
  return {
    environment: env.APP_ENV,
    release: env.APP_RELEASE,
    siteUrl: env.WEBSITE_URL,
    watch:
      env.APP_ENV === "production" && env.WATCH_KEY && env.WATCH_HOST
        ? {
            key: env.WATCH_KEY,
            // first-party ingest path (workers/app.ts) when it is on and has its secret, else watch's own host
            host: env.WATCH_PROXY === "1" && env.WATCH_PROXY_SECRET ? proxyHost(env.WEBSITE_URL) : env.WATCH_HOST,
          }
        : null,
  };
}
