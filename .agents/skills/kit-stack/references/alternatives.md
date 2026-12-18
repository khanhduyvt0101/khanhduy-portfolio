# Alternatives and their triggers (app core)

An alternative is right only when its trigger holds (`kit/core/docs/standards/appcore.md`); otherwise keep the
default.

| Layer | Default | Alternative: trigger |
|---|---|---|
| Database | D1 (Worker), SQLite (Bun) | Postgres: vector or heavy full-text search, several writer processes, D1 near its cap |
| Coordination | none | Durable Objects: realtime or per-entity state; never a new Redis |
| API | oRPC `/rpc` | public `/api/v1` allowlist: an outside consumer exists; hand-written REST: a platform dictates the shape |
| Auth | better-auth, magic link + Google | passkeys: a B2B customer asks; SSO/SAML: a signed deal pays for it; orgs: a plan sells seats |
| Payments | provider checkout + portal + tax, company as merchant | merchant of record: owner decision for a consumer product needing many tax registrations; meters: post-paid B2B |
| Store IAP | RevenueCat | its hosted paywalls: a paywall with no custom logic that wants tests without a release |
| Email | platform binding (Worker), Resend (Bun, marketing) | none planned |
| Jobs | Worker cron | leased jobs table: retries or external effects; queues: sustained load; workflows: long multi-step runs |
| i18n | English only | Paraglide (web) / string catalogs (native): owner decision or measured demand |
| AI | `core/ai` + the company's model API | another AI SDK provider: missing capability or a contract |
