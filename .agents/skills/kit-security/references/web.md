# Web and API (app-security rows 6-9, 13-26)

## Cookies and sessions (rows 6-7)
- The web pack's `create-auth.ts` sets the session cookie host-only on the API host. A product whose website reads
  the session in SSR sets `AUTH_COOKIE_DOMAIN` and moves previews to another registrable domain; nothing else.
- The pack's unit test asserts HttpOnly, Secure, SameSite=Lax and no `Domain` on the emitted cookie. Keep it.

## Guards and ownership (row 8)
- oRPC: `publicProcedure`, `protectedProcedure`, `serviceProcedure`. Every query on user rows filters by
  `context.user.id` (and the tenant id). Write the authz test with two users: B cannot read, change or delete A's row.

## Headers and CSRF (rows 9, 20)
- API (`create-app.ts`): `API_SECURITY_HEADERS` on every response; `csrfRefused(request, trustedOrigins())` before
  routing unsafe methods; signed webhooks and bearer calls are exempt by construction (no cookie or a bearer header).
- Website: set CSP and headers on the final SSR response (redirects and errors too) with `siteCsp({ nonce, ... })`;
  add Turnstile and payment origins only where used; compose with the support-chat helper's sources. Worked example,
  Permissions-Policy and the test: `kit/core/security/README.md` "Website header policy".
- A meta tag cannot set `frame-ancestors`: headers only.

## Rate limits (rows 13-17)
- Workers: one `ratelimits` binding per bucket in `wrangler.jsonc` (namespace per app + env + bucket, previews too);
  `if (!(await limit(env.RL_COSTLY, key))) return c.json({ error: "rate_limited" }, 429)`.
- Key: `clientKey(request)` before sign-in or first registration, the user or key id after.
- Sign-in: better-auth `rateLimit: { enabled: true, storage: "database" }` (needs its `rateLimit` table) and a
  per-address cap on magic-link mail.
- Turnstile: the magic-link form sends the token; the server calls `verifyTurnstile(token, { secret, hostname,
  action: "sign-in" })` and answers the same success shape when it fails (no mail sent).

## Input and bodies (row 18)
- `bodyLimit` (1 MB default) before parsing; zod schemas on every route; reject unknown input with 400.

## Webhooks (row 23)
- Read the raw body once (bounded), verify, then parse. Dedupe on provider + tenant + event id in the same
  transaction as the effect. Return 2xx only after commit.

## Fetch and uploads (rows 25-26)
- Workers: `guardedFetch(url, { allowOrigins: [...] })` for configured APIs. A user-supplied URL goes to a host job
  that uses `publicFetch` from `@kit/security/public-fetch`.
- Uploads: stream with a size cap, `checkUpload(bytes, { maxBytes, allow })`, store under a random private key,
  serve as attachment with nosniff from the API or a cookieless origin.

## security.txt (row 47)
- One kit value (`security.txt` contact, policy URL) renders `/.well-known/security.txt` with `Expires` under a year.
  Turn it on only after a test mail to the contact reached the support desk.
- Render it per request (the pack route `website/app/routes/security-txt.ts`, `Expires` 300 days ahead). Never a
  static `public/.well-known/security.txt` or a hard-coded date: it ages out unnoticed. Every gate refuses one (step
  `security-txt`), `kit doctor` reports `security-txt-fixed-expires`. A site without SSR serves it from its Worker or a
  Pages Function (`functions/.well-known/security.txt.ts`).
