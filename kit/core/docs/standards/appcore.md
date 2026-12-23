# Standard: app core blocks (data, API, auth, billing, email, flags, i18n, content, UI, mobile, support, AI, jobs)

Applies to every NEW app and NEW code. One default per area; an alternative needs its named trigger. The how-to
lives in the skills `kit-data`, `kit-api`, `kit-billing`, `kit-email`, `kit-ai`, `kit-ui`, `kit-stack`; tracking
and money events are `tracking.md`.

## Scope

1. Defaults are for new apps and new code. Every shipped wire contract is frozen: licence endpoints and bodies,
   error bodies, pagination parameters, auth ownership models (anonymous device bearer, private links, guild,
   couple, manager sessions), refund rules already promised, store product ids, payment lookup keys.
   Existing code moves only through a named migration step with a pilot and replay tests (old clients, payment
   events); never "migrate when touched". An endpoint is never retired on zero recent traffic alone (offline
   clients exist).
2. A block is a small `core/<sdk>`, a pack template file (scaffolded once, then product-owned) or a skill. No new
   service, no exceptions manifest.
3. Tests never call a real AI model, payment provider or mail provider: every block ships a fake or a capture
   transport.
   Check: review; the pack flow tests run with fakes.

## Data

4. Store by runtime: Worker -> D1; Bun server or bot -> one SQLite file (WAL); Drizzle + drizzle-kit, one store
   per purpose. Postgres only on a trigger: vector or heavy full-text search, more than one writer process, or a D1
   database nearing its size cap. No new Redis; Durable Objects only for realtime or per-entity coordination.
5. Tenancy: every app has ONE `resolveScope(req)` returning `{kind: "user" | "org" | "guild" | "shop" | "couple" |
   "device", id}`, derived from the verified session, key or membership, never from request input. Tenant tables
   carry the owner column plus an index; unique keys, caches and jobs are scoped to the same owner. A cross-tenant
   denial test is a critical-flow test; an explicitly shared resource gets its own allow test.
   Check: the denial test in the product's gate; template `server/lib/resolve-scope.ts`.
6. Migrations: one journal and one migration owner per store, never replay a different journal. Order: expand ->
   API -> clients; contract only after old writers and rollback builds are gone.
7. Stores are declared in `kit.config.ts` `stores: [{ id, kind: "d1" | "sqlite" | "pg", ref }]`: the backup vault
   reads them.
   Check: `kit doctor` finding `stores-undeclared` (report only).

## API

8. oRPC on `/rpc` for first-party clients; plain routes for webhooks, auth, health and licence. A public HTTP API
   only when an outside consumer exists (public API, automation nodes, extensions, native clients that outlive
   deploys): an ALLOWLIST of procedures through the oRPC OpenAPI handler at `/api/v1`, its `openapi.json` diffed by
   the compat gate. Authorization is enforced inside the procedure, identical on both transports; a private
   procedure is never mirrored.
9. New public endpoints: RFC 9457 problem details with a stable `code`; cursor pages `{ items, nextCursor }`;
   `Idempotency-Key` on money and side-effect POSTs, claimed atomically per (principal, operation, key) with a
   payload hash (pending -> 409, same key with another payload -> 422, done -> the stored response replayed);
   `RateLimit` / `RateLimit-Policy` headers, 429 with `Retry-After`. Limiter: the Worker rate-limit binding, a
   store counter on Bun; process memory only for abuse limits, never for spend. New public keys: the better-auth
   API-key plugin (opaque, hashed, per-key limits from the plan). Existing key schemes and error bodies stay.
   Check: template `server/lib/public-api.ts` tests.

## Auth and licences

10. better-auth for new apps with accounts: magic link + Google, sessions in the product database; Sign in with
    Apple when an iOS app has social login, in-app account deletion when accounts exist. New web apps use the
    upstream Better Auth UI blocks; auth screens are not copied. Accounts are never linked by email match alone.
    Organizations and seats only when a plan sells seats. Licence keys for new desktop, CLI and extension apps:
    one `core/license` (issue once per grant, lookup hashes, suspend and revoke propagate); the existing licence
    contracts stay behind their handlers with fixtures. Offline grace is per product and documented.

## Billing

11. Payment provider REST with a pinned API version; checkout, billing portal and tax with the company as merchant,
    one provider account per product; one `plans.ts` table per app; store IAP through RevenueCat. Fulfil only on a
    paid status or an explicit free grant. The catalogue (products, prices by lookup key, tax codes, portal,
    webhook endpoint) is a spec module `stripe-catalog.ts` applied by `kit stripe catalog plan|apply`; a shipped
    lookup key or metadata tag key never changes. Meters, several currencies or tiers: Terraform (skill kit-billing).
    Check: `kit stripe catalog plan --check` = 0 changes against the live account.
12. Webhook rule (exact): (1) verify signature, account and livemode; (2) claim (provider, account, environment,
    event id) as a unique row and commit the local effects plus the done-mark in ONE transaction, or roll both
    back; (3) external effects: commit resumable pending work before the 2xx, a stable business key per effect,
    marked done only after success; (4) effects are idempotent by provider object id. Snapshot events stay.
    Step (1) is `checkStripeEvent` in `core/billing`.
    Check: the webhook replay tests: duplicate, concurrent, interrupted, reversed order, distinct ids for one order.
13. Entitlements: one `grants` table (`source`, `source_grant_id`, `scope`, `feature` or `plan`, `state`,
    `starts_at`, `ends_at`) and one `can(scope, feature)`. Partial refunds keep access unless the product says
    otherwise; stale events are rejected by provider time; store transfers move the grant. Trials: web per plan,
    stores through intro offers. Usage: prepaid credits with an ATOMIC reserve -> settle per billable operation,
    never a balance checked in process. Post-paid meters only for B2B; agent payment protocols, actor
    pay-per-event, platform currencies and marketplace billing only where the platform forces them.
    Check: `core/billing` (`applyOnce` + `claimInsert`, `grantUpsert` + `can`, `revenueCatGrant`, credits
    `reserve`/`settle`); its contract test runs the replay cases on SQLite.
14. Refunds: each product keeps its own published policy; there is no shared refund module or rule. A refund goes
    through support's verified-purchase path; support facts never authorise one.

## Email

15. Worker transactional mail: the platform's email binding. Bun servers and ALL marketing, lifecycle and
    newsletter mail: the existing mail provider (Resend) with the RFC 8058 one-click header pair and POST,
    preferences and suppression fed by bounces and complaints. A separate sending subdomain only for apps that send
    marketing; SPF, DKIM, DMARC aligned. Login, licence and receipt mail ignore marketing opt-out. Suppression and
    opt-out state are carried over before the first send on a new provider.
    Check: `core/email` (`sendMail` over `cfBindingTransport` / `resendTransport` / `captureTransport`, RFC 8058
    pair and suppression enforced for `category: "marketing"`, `unsubscribeToken`, `isOneClickPost`,
    `suppressionOf` for the provider webhook). Templates stay in the product.
    Every mail has a plain-text part, and no mail shows raw markdown (`**`, `#`, `[x](y)`, backticks, `- ` bullets in
    HTML): text written in markdown (notes, answers, replies) is rendered with `core/email` `markdownToHtml` /
    `markdownToText`. Check: a test renders a sample with markdown and asserts `hasRawMarkdown` is false.

## Flags, config, i18n, content

16. `env.ts` parsed with zod at boot, fail closed (legacy env names mapped first); `flags.ts` typed constants with an
    env override; no flag service. Remote config only for `minVersion` of store-installed clients, last cached value
    kept on failure.
    Check: `kit doctor` finding `env-schema-missing` (report only); templates `env.ts`, `flags.ts`.
17. English first; a locale is added by owner decision or measured demand (web: Paraglide; native: string catalogs).
    Blog content is markdown in the repo (MDX where a product needs components); no CMS; SEO plumbing comes from
    the kit: `core/site` (sitemaps, robots.txt, JSON-LD, page meta, IndexNow, llms.txt, machine-twin noindex; blog
    images: module `blog-images`). Existing URLs are preserved and tested; moving to it, the old and new
    sitemap/robots/meta output diff clean.

## UI and mobile

18. shadcn stays product-owned: no shared UI package, no private registry. The kit owns the token contract
    (`theme.css` variable names), the pack blocks and skill `kit-ui`. On an upstream refresh record the revision and
    review local hooks, providers and translations before overwriting.
19. Mobile shares only billing (RevenueCat adapter), purchase/restore/disclosure with terms and privacy, the account
    deletion row, feedback, telemetry and the `minVersion` gate. Paywall, onboarding and settings screens stay per
    app. Upgrades are tested against existing local state (entitlement, quota, onboarding progress); restore works.
    The shared parts are the core module `mobile` (`kit/core/mobile/ios/KitMobile` Swift package, `kit/core/mobile/android`
    Gradle modules; contracts in its README, how-to in skill `kit-mobile`).

## Support

20. Launcher + responder + desk unchanged. One `support/facts.md` per product, read by the responder; its prices
    match `plans.ts` (a test or review). Email-only before the first paying user.

## AI

21. `core/ai`, a thin wrapper on the AI SDK with a purpose -> model map (`models.ts`). The cost guard decides BEFORE
    EVERY billable attempt, retries and fallbacks included; actual cost is reported, billed failures too; a call is
    never metered through two wrappers. Prompts live in source with `promptId` and a content hash logged per call.
    Native apps reach models only through the backend. Tests use a fake model.
    Check: `core/ai` (`spendGuard` per isolate, `decideAttempt` / `runGuarded`, `defineModels`; `@kit/ai/testing`
    `fakeGuard` + `fakeModel`) on `core/cashbook`; products keep no guard wrapper of their own.

## Jobs

22. Worker cron for simple periodic work. When retries or external effects matter: a leased jobs table (one active
    runner per lease, owner-checked completion, a watch check-in, in-flight ids kept across releases). Queues for
    sustained load or parallel consumers; workflows for long multi-step runs; per-entity timers with object alarms.
    Check: template `server/lib/jobs.ts` test (two runners, one lease).

Not built: shared UI package or registry, `core/api`, `core/jobs`, `core/db`, a flag service, an LLM gateway, a
prompt registry, a thin-events migration, a provider entitlements API, new Redis or job queues, a CMS, a newsletter
tool, forced passwordless, an exceptions manifest, a shared refund module.
