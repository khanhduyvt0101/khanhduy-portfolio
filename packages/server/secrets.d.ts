/** Secrets set with `wrangler secret put` (not in wrangler.jsonc, so `wrangler types` cannot see them). */
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET?: string;
    GOOGLE_CLIENT_ID?: string;
    GOOGLE_CLIENT_SECRET?: string;
    POLAR_ACCESS_TOKEN?: string;
    POLAR_WEBHOOK_SECRET?: string;
    /** cashbook client of this Worker; unset = paid calls run unguarded (local development, tests). */
    CASHBOOK_URL?: string;
    CASHBOOK_CLIENT?: string;
    CASHBOOK_SECRET?: string;
    /** Server key of this app on the feedback service; production only. Elsewhere reports are captured. */
    FEEDBACK_SERVER_KEY?: string;
    /** Inbox secret key of this product on the support desk (live chat identity); production only. */
    LIBREDESK_INBOX_SECRET?: string;
    /** Shared with the product's own processes (the Discord bot) for service procedures; unset = none accepted. */
    SERVICE_TOKEN?: string;
    /** Shared secret of the first-party ingest path `/k/*` (watch holds the same value); unset = the path answers 503. */
    WATCH_PROXY_SECRET?: string;
  }
}
