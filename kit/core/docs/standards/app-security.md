# Standard: app security

Applies to every product, company service and internal tool built from the kit, by tier. Rules only: how-to is
skill `kit-security` (references `web`, `ai`, `data`, `host`, `supply-chain`, `incident`); store signing and key
custody are skill `kit-app-release`. `security.md` stays the autopilot decision layer. Shared code: module
`kit/core/security` (README); the web, service and discord packs wire it.

Enforced by: **T** pack template or `core/security`, **U** pack unit tests (in `gate full`), **G** gate, **HS** the
host-security module, **D** `kit doctor` (ratchet: no new violation), **J** the daily `security` job, **P** deploy
preflight, **S** skill. A control whose gate cost misses its target (under 2 s in `gate full`) moves to the daily job.

## Principles

1. Secure by template: a new app is at baseline with zero per-app work. A template edit does not update existing
   repos; each control lands in an existing product when its pack wave touches it.
2. One pattern per problem per runtime: one limiter, one verifier file, one fetch guard, one secrets flow, one
   audit call, wired in the existing templates. No wrapper package and no new service.
3. Machines decide: every check ends in pass, auto-fix or a digest line. Existing holds stay (`security.md`,
   `gates.md`, `deploy.md`).
4. Fail closed: a missing secret, bad signature or unknown origin refuses. Stated exceptions: a licence-store outage
   answers 502 and never revokes a paid licence; the Cashbook guard is a budget signal, fail-open in production.
5. Old clients never break: new challenges apply only to flows that can carry them; old fields, routes, error
   meanings and key formats stay readable (`deploy.md`).
6. Gates stay fast: `gate full` checks what the change adds; fleet-wide scans run in the daily job and host timers.
7. Least privilege: one credential per app, environment and purpose; one OS user per app and environment; an AI
   feature never holds more rights than the user it serves.

## Tiers

| Tier | A product is this tier when ANY is true |
|---|---|
| T0 | ALL of: no accounts, no stored user data, no money, no user URL or file handled server-side (declared and confirmed by doctor) |
| T1 | Default, and the tier of anything unknown: accounts, user content or personal data (an email counts), a user file or URL handled server-side, a bot in other people's servers, hosted checkout only |
| T2 | Stores third-party tokens, user API keys or `sensitive` data; AI with tools or outbound effects; money moving out by API (payouts, refunds, marketplace); a company service or internal tool holding fleet credentials |

`security.tier: 0 | 1 | 2` in `kit.config.ts`; missing means 1. `kit doctor` derives a floor from enabled
capabilities only (auth pack on, upload route, AI tools, a `sensitive` row in `docs/data.md`, a payout or refund
call, a fleet credential in `wire.env`) and fails `security-tier-too-low` when the declared tier is lower. Dormant
names never raise it. A product may declare higher, never lower.

## Baseline (every app)

| # | Control | Rule | By |
|---|---|---|---|
| 1 | Secret storage | The secrets store is the only source; Workers get values through `kit secrets push`; hosts get one root-only 0600 `/etc/kit/<id>/env` per app instance. Vault and signing custody are recovery copies (`secrets.md` 1) | T; D |
| 2 | Secret injection | Never in git, prompts, logs, argv or unit files; agents use names only (`secrets.md` 2-4). Deploy refuses a production value in a non-production env | G gitleaks; P |
| 3 | Rotation | Every own-issued secret has a `rotate` entry; a leak rotates automatically where the entry is eligible, else an urgent digest line | HS; J |
| 4 | Publish-key expiry | Publish keys per channel with issue date and lifetime, only on the signing or release host; warn 30 d and 7 d before | D; J |
| 5 | Least privilege | One credential per app, env and purpose; preview never holds a production value (`environments.md` 5) | T; HS |
| 6 | User auth | better-auth from the web pack: magic link (15 min), optional OAuth, session 60 d, `trustedOrigins` from env. No passwords, no home-made auth. HttpOnly, Secure, SameSite=Lax asserted on the emitted cookie | T; U |
| 7 | Cookie scope | A production session cookie never reaches a preview host: host-only on the API host by default; a product that shares it with its website runs previews on another registrable domain (`environments.md` 12) | T; U |
| 8 | Authorization | Every procedure states its guard (`public`, `user`, `service`); every query on user data filters by the session user id (and org, guild or shop). Jobs and restores act as a named service principal | T; U; S |
| 9 | CSRF | An unsafe cookie-authenticated request is refused unless `Origin` exactly matches `trustedOrigins`, JSON and RPC included. Signed webhooks and bearer or service-token calls are exempt | T `csrfRefused`; U |
| 10 | User API keys | `<prefix>_<env>_<32 random bytes>`, stored as SHA-256 with a lookup prefix, shown once, scoped, revocable; legacy formats stay readable | T `api-key` |
| 11 | Licences | The web pack key store and its route contract, unchanged; on a device the key is a secret | T |
| 12 | Service tokens | `x-service-token`, constant-time compare; an unset secret refuses all; target one token per caller per env | T; HS |
| 13 | Rate limit, Workers | `limit()` over the `ratelimits` binding, one namespace per app, env and bucket (previews too): `write` 60/60 s, `costly` 10/60 s, `public` 300/60 s. Key: source IP before sign-in, then user or key id. Approximate per location | T |
| 14 | Rate limit, sign-in | better-auth `rateLimit.storage = "database"` on every runtime; mail sends also limited per normalized address | T |
| 15 | Quotas and spend | Strict quotas and caps are DB counters or Cashbook keyed by an authenticated subject, reserved atomically before the call. The Cashbook guard today is a budget signal, not a hard cap | T |
| 16 | Rate limit, Bun services | The same `limit()` on a bounded in-process limiter; client IP only from the header the proxy overwrites | T |
| 17 | Bot protection | Turnstile only on browser forms that send mail or cost money; the server checks success, hostname and action with a timeout. Native, CLI and bot callers use their credentials and rows 14-15 | T `verifyTurnstile` |
| 18 | Input | Every route, procedure, command and tool parses input with a schema; unknown input is 400; bodies capped before decoding (1 MB default); no casts of request bodies | T; S |
| 19 | Errors | Unhandled errors answer a generic 500 and report once to Watch; no traces or secrets in responses | T |
| 20 | Headers | API: `default-src 'none'`, `frame-ancestors 'none'`, nosniff, `strict-origin-when-cross-origin`. Website: headers on the final SSR response and static assets: `object-src 'none'`, `base-uri 'self'`, script nonce or hashes, composed with the support-chat helper | T; U |
| 21 | HSTS | At least 1 year from the edge on every zone; `includeSubDomains` only when safe; preload never (`deploy.md` 16) | HS |
| 22 | CORS | Credentials only for `trustedOrigins`; explicit methods and headers; never `*` with credentials | T |
| 23 | Inbound webhooks | Verify with the provider's scheme over the bounded raw body before parsing (Stripe, Discord Ed25519, Telegram secret header, Shopify HMAC, Standard Webhooks); dedupe by provider + tenant + event id, committed with the effect | T `webhooks`; U |
| 24 | Outbound webhooks | Added on first need, signed per Standard Webhooks with a secret per endpoint | S |
| 25 | SSRF | Workers fetch only configured https origins (`guardedFetch`); arbitrary user URLs only on a host through `publicFetch` (public addresses, pinned connection, byte cap, deadline, no credentials across hosts) | T |
| 26 | Uploads | Streamed size cap; type by magic bytes; random private key; authorized download served as attachment + nosniff or from a cookieless origin; SVG and HTML never rendered on the app origin | T `checkUpload`; S |
| 27 | Data map | `docs/data.md`: store, class (`public`, `internal`, `personal`, `sensitive`), retention, deletion path | T; D `data-map-missing` |
| 28 | Encryption | TLS in transit; provider encryption at rest; recoverable third-party credentials sealed (AES-256-GCM + HKDF, purpose, key version, record binding) | T `seal` |
| 29 | Deletion | One `deleteUser(id)` per product (sessions, rows, objects, caches, processor copies; financial and audit records stay); deletions re-applied after any restore from a log kept outside the restored store. Telemetry carries ids, never emails | T; S |
| 30 | Lockfile | A tracked `bun.lock` where a manifest exists, frozen in every gate but `fast` | G |
| 31 | Cooldown | 3 days (259200 s) in `bunfig.toml` `install.minimumReleaseAge` and in the dependency bot; the daily CVE job excludes only the exact approved fix | T; D |
| 32 | Lifecycle scripts | `trustedDependencies` explicit in the root `package.json` (empty where possible); `kit update` seeds it from the scripts bun runs today (`bun pm untrusted`), never an empty list that stops a native build; a new entry is a doctor finding | D |
| 33 | Updates | Self-hosted dependency bot, grouped PRs, never automerge; CVEs stay on the daily `security` job | J |
| 34 | CVE scan | osv-scanner when a lockfile changed (new High/Critical with a fix fails); image and host scan daily; a skipped scanner is reported as skipped | G; HS |
| 35 | SBOM | One SBOM per running image; signatures where an edition or channel requires them | HS |
| 36 | systemd | Stateful services run as a stable `kit-<id>-<env>` user with the template hardening drop-in; `HOST` defaults to loopback | T; HS `isolation` |
| 37 | Docker | Non-root `user`, `cap_drop: [ALL]`, `no-new-privileges`, `read_only` + tmpfs, ports on 127.0.0.1, no `privileged`, host network or docker.sock, image pinned by digest; the final stage takes the distro's security updates at build; the dependency bot moves base digests weekly and the `security` job rebuilds every running image older than 7 days through the product's release (fixes never pile up between scans) | T; D; HS; J |
| 38 | `isolation` check | Read-only host check over managed units and containers; ratchet: no new violation; existing units migrate when their wave touches them | HS |
| 39 | Host | Default-deny firewall, keys-only SSH, unattended upgrades, drift heal, weekly surface scan (`host-operations.md`) | HS |
| 40 | Autopilot | `security.md` unchanged | runner |
| 41 | AI in products | One run gets at most two of: untrusted input, private data, state-changing or outbound tools. Identity, tenant, budget and allowed actions bound outside the model; effects authorized as the calling user; output rendered escaped | T `ai.ts`; U; S |
| 42 | Signing | Signing only on the signing host; untrusted builds never see publish secrets; a key table per product | S `kit-app-release` |
| 43 | Store review | Privacy labels and permission texts come from `docs/data.md`; never under-declare | S |
| 44 | Backups | Every store hourly to the append-only restic vault plus an off-site copy; the backup check knows `kind: restic` (freshness + drill proof); age-pq for public-key exports (`crypto.md` 3) | HS |
| 45 | Audit log | `audit(actor, action, target, outcome)`: sign-in results, role changes, API-key create/revoke, payment transitions, account deletion, admin reads. Opaque ids only | T `audit` |
| 46 | Incident | One runbook: contain (rotate, revoke sessions, pull the release), scope, restore, notify, add the attack as a test | S |
| 47 | Disclosure | `/.well-known/security.txt` on every public origin from one kit value (`Contact`, `Expires` < 1 year, `Policy`), rendered per request (never a static file or a hard-coded date), only once the mailbox reaches the support desk; no bounty | T; G; D; HS |
| 48 | Tests | `gate full`: gitleaks on new commits, osv on lockfile change, header and authz unit tests. DAST = the weekly passive surface scan; missing headers and `security.txt` are findings | G; U; HS |

## Tier deltas

T0 is the baseline minus auth, uploads, deletion and audit. **T1 adds:** one authz test per resource router (user A
cannot read, change or delete user B's row; same across org, guild or shop); `docs/data.md` and `deleteUser`
required (doctor fails on absence); enforced site CSP; audit events of row 45; one duplicate-payment-event test.
**T2 adds:** recent sign-in (15 min) before creating API keys, changing payout or billing owner, exporting or
deleting; money and permission changes write an `audit_log` row in the same transaction; every recoverable
third-party token and user API key sealed; 3-5 stub-model tests that refuse cross-user, unlisted-tool and
exfiltration calls; hard spend caps with atomic reservation (`failMode: "closed"` on that path); `isolation` hard
fails in preflight; the store is in the restore-drill rotation.

## Per platform (deltas only)

| Platform | Rule |
|---|---|
| Web / Workers | `workers_dev: false`; preview never binds a production store; nothing in `localStorage` |
| Bun service | rows 36-37; `HOST` loopback behind the proxy or tunnel; notes and paid calls have an owner and a subject |
| Discord | minimal intents; `allowed_mentions` empty by default; admin commands check the caller's role on every call; HTTP interactions Ed25519-verified |
| Editor extension (`editor-ext`) | secrets only in the editor's secret storage; no remote code or `eval`; webviews with a CSP; no process-wide error handlers; telemetry opt-in and the editor's switch wins; Entra publish secret expires (730 d) |
| Automation clients (`automation-node`) | API key only in the platform's credential store, sent as a bearer header, never logged; fixed API host; `Idempotency-Key` on writes; npm package without runtime dependencies or install scripts; the GitHub publish workflow is tag-only, `contents: read`, actions pinned by commit |
| Telegram (future pack) | one mode per bot and env; webhook secret header + `update_id` dedupe; admin commands check chat admin status |
| iOS / Android | minimum entitlements with purpose strings; no secrets in the binary; purchases validated server-side; Keychain / Keystore only |
| macOS | hardened runtime; signed update feed; the licence key in the Keychain is a secret (never logged, shown masked) |
| Windows / Linux desktop (future pack) | the Windows channel stays disabled until a pilot app needs it (no signing spend now) |
| Browser extension (`browser-ext`) | MV3, minimum permissions, host access optional at use, no remote code, sender checked, no `externally_connectable`, never `storage.sync` for secrets; store keys expire (Edge 72 d) |
| MCP | static tool descriptions; tool results untrusted; remote servers: OAuth audience = this server, exact redirect URIs, tokens never passed upstream |
| Shopify / Stripe / Slack / Notion apps (`saas-embed`) | host signature over the raw body before parsing (Shopify HMAC, `Stripe-Signature`, Slack signing secret + 5-minute window); Shopify ID token checked (HS256, audience, expiry, issuing shop) on every embedded call; privacy webhooks mapped to export, delete-customer and tenant cleanup, never all to `deleteUser`; tokens sealed per tenant; OAuth state in a `__Host-` cookie; least scopes |
| Apify actor (`actor`) | input schema is the validation; secret inputs `isSecret`, never logged or written to the dataset; no inbound requests |
| Internal tools and company services | the baseline at T2; private unless they must be public; untrusted build workers hold no publish or fleet secrets |

## Not done (dropped)

Generic AI wrapper, webhook dispatcher and outbox; dependency-bot automerge; a second secrets scheme or a vault
service; SIEM; paid WAF or bot management; DAST in a gate; SLSA L3 everywhere; pentest vendors and bounties;
`DynamicUser` for stateful services; mass edits of existing units; HSTS preload; password auth; certificate pinning
in mobile apps; threat-model documents per app (the tier field and `docs/data.md` replace them).
