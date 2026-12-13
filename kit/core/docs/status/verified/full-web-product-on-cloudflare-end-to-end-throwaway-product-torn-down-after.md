# Full web product on Cloudflare, end to end (throwaway product, torn down after)

Run 2026-12-08 on a product rendered with `kit init product --platforms web` (Kit 954c089 plus the fixes below),
on a company Cloudflare account, product domain = a subdomain of a company zone, deleted the same day.

Verified for real:

- Preview slot (`bun run preview <slot>`): three Workers, preview D1 migrated, custom domains with their own
  certificates (about 3 minutes; a host two levels below the zone gets its own certificate), smoke 12/12. A second
  slot got its own session secret from the script (note 0.2.0-web-preview-auth-secret).
- Production gradual rollout (`bun run deploy:production`): source maps uploaded, D1 bookmark, migrations, then API,
  website and app each 10% canary -> health pinned to the new version -> 120 s observation (health + watch error
  count with a project-scoped token) -> 100%; smoke 12/12. Three releases: first (API gradual over a
  secrets-only Worker, website and app first deploys), second (additive migration, all three Workers gradual).
- Automatic rollback on watch errors: a release whose new route throws; 12 requests pinned to the canary version
  -> 7 error events for the release (limit 3) -> all traffic back to the previous version, exit 5, website not
  deployed; the issue's stack was symbolicated from the uploaded maps.
- D1 restore drill: Time Travel restore to the bookmark the deploy recorded before the migration: the new table and
  its migration record were gone, earlier rows kept, API healthy.
- Magic-link sign-in from the app: email through the Worker `EMAIL` binding (production only) delivered to a real
  company mailbox within a minute, DKIM `d=<product domain> s=cf-bounce`, spam score 1.4; the link signed the user in
  on the app host (cookie on the product domain).
- Authenticated oRPC from the client: a note added in the app is stored for that user.
- watch: server and browser events of the session under the product id (sign-up, sign-in, email sent, note added,
  checkout started, purchase completed, order refunded, page views, web vitals); 0 issues before the drill.
- feedback: a bug report from the app widget reached the feedback service under the app id (`platform web`,
  `app_version` = the release) and showed in "My reports".
- cashbook: the production Worker ran with cashbook credentials behind an Access service token; signed
  `/v1/guard/state` and `/v1/guard/check` for the product answered allow; read back on the server: one usage event
  (email, prod, the magic-link mail through `guard`) and the webhook's sale + refund revenue entries.
- Payments in the provider's SANDBOX (no real money): pricing -> checkout -> test card -> back on the account
  page as Pro; signed `order.paid` webhook 200 -> order paid; refund -> `order.refunded` 200 -> order refunded.

Kit bugs found and fixed: routes / custom domains / crons never applied by a gradual release, and no certificate
wait before the canary (note 0.2.0-rollout-apply-triggers); preview slots without a session secret (note
0.2.0-web-preview-auth-secret); a sandbox order booked as production revenue when a production Worker points at
the sandbox, as this run did on purpose (note 0.2.0-web-sandbox-not-revenue).

Not verified here: live payments (sandbox only); a scheduled cron run in production; mail placement beyond one
mailbox.
