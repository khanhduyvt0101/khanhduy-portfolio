/** Release id injected by Vite at build time (vite.config.ts). */
declare const __APP_RELEASE__: string;

/** Secrets set with `wrangler secret put --env production` (not in wrangler.jsonc, so `wrangler types` cannot see them). */
declare namespace Cloudflare {
  interface Env {
    /** shared secret of the first-party ingest path `/k/*` (watch holds the same value); unset = the path answers 503 */
    WATCH_PROXY_SECRET?: string;
  }
}
