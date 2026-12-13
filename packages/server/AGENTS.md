# packages/server

API Worker `khanhduy-portfolio-api` (Hono on Workers): the only package touching D1, billing and email.

| Need | Where |
|---|---|
| Routes | `lib/create-app.ts` (paths, schemas: `@khanhduy-portfolio/util/api`) |
| oRPC | `lib/router.ts`, `lib/orpc.ts`, bot: `lib/service-auth.ts` |
| Entry, cron | `lib/worker.ts`, `lib/scheduled.ts` (monitor `khanhduy-portfolio-api-cron`) |
| Database | `lib/schema.ts` (Drizzle), `lib/get-db.ts`, `drizzle/` |
| Auth | `lib/create-auth.ts` (better-auth: magic link, Google), `lib/session-user.ts` |
| Billing | `lib/{create-checkout,polar-webhook,record-order,mcp-install,license-keys}.ts` |
| Email | `lib/send-email.ts` (`EMAIL` binding, transactional), `lib/emails/` |
| Telemetry, cost | `lib/telemetry.ts` (events: `util/lib/events.ts`), `lib/cashbook.ts` |
| Deploy | `scripts/{preview,deploy,smoke}.ts` |

Rules

- Paid calls (AI, TTS, email, OCR): `cashbook().guard(...)` or `.guardedFetch(...)`.
- `track` events, `captureHandled` caught errors (`kit-tracking`). Never log a secret.
- Schema: edit `lib/schema.ts`, `bun run db:generate`, commit `drizzle/`. One migration per PR, compatible with
  the previous Worker (gradual deploys): new columns nullable or defaulted; drop or rename in a later release.
- The example `note` table: before the first deploy, replace it in the same PR with two `db:generate` runs, first
  without `note`, then with the new tables. One run that drops a table and adds another asks "rename or create?"
  and fails in a shell without a terminal.
- `context.db` (oRPC) is the driver-neutral Drizzle type (tests run it on SQLite): D1's `batch` is not on it.
- Access comes from the `order.paid` webhook, never the checkout redirect.
- New env var: `wrangler.jsonc` (both envs), secrets `secrets.d.ts`, then `bun run types`.

Essential flows (`test/<name>.test.ts`; skill `kit-testing`)

- `health`: `/healthz` is 200 with D1, 503 without.
- `auth-session`: magic link -> session; events and errors reach a fake ingest.
- `orpc`: sign-in (fake `EMAIL` binding) -> client calls the router.
- `polar-webhook`: only signed accepted; MCP install paid -> active, refund ends.
- `attribution`: first/last-touch cookies -> sign-up -> checkout metadata -> signed `order.paid` -> `attribution`
  rows on user and order + `purchase_completed` props; hand-off and app install claims; `/go` on site.
- `license-keys`: pinned provider version; only a definite provider "no" counts.

Commands: `bun run dev|test [file]|typecheck|build` (no deploy).
Gates (repo root): `bun run gate:fast|full|deploy|extended`.
