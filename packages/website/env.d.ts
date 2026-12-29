/** Release id injected by Vite at build time (vite.config.ts). */
declare const __APP_RELEASE__: string;

/** Secrets set with `wrangler secret put --env production` (not in wrangler.jsonc, so `wrangler types` cannot see them). */
declare namespace Cloudflare {
  interface Env {
    /** shared secret of the first-party ingest path `/k/*` (watch holds the same value); unset = the path answers 503 */
    WATCH_PROXY_SECRET?: string;
    /** server key of app `khanhduy-portfolio` on the kit feedback service (contact form, `POST /api/contact`); unset = the form answers "Couldn't send" */
    FEEDBACK_SERVER_KEY?: string;
  }
}

/** Files of this release (`wrangler.jsonc` `assets`): `wrangler types` leaves the binding out because the build names the folder. */
interface Env {
  ASSETS?: { fetch(url: URL): Promise<Response> };
}
