---
name: kit-security
description: Use when adding auth, uploads, webhooks, AI tools, deps or a service. Apply app-security.
---

# kit-security

Put a product at its security baseline and keep it there. Rules: `kit/core/docs/standards/app-security.md`
(`docs/standards/app-security.md` in a kit checkout). Code: module `kit/core/security` (README). This skill says
how; it never restates a rule, it names it by row.

## When

- A new product, or a pack wave touches an existing one (backport the template controls then, not in bulk).
- Adding sign-in, an upload, a user-supplied URL, a webhook, an API key, an AI feature with tools, a paid call.
- Adding a dependency with install scripts, a container, a systemd unit or a public name.
- `kit doctor` reports `security-tier-too-low`, `data-map-missing`, `bunfig-cooldown-missing`,
  `trusted-deps-implicit`, `compose-unhardened` or a host-security `isolation` finding.
- A suspected leak, intrusion or abuse (reference `incident.md`).

## Steps

1. Tier. Read what the product does and set `security: { tier }` in `kit.config.ts` (app-security "Tiers"); when in
   doubt, the higher one. Verify: `kit doctor` shows no `security-tier-too-low`.
2. Data map. Fill `docs/data.md` (one row per store: class, retention, deletion path) and wire `deleteUser(id)`
   (reference `data.md`). Verify: the deletion test removes a seeded user's rows and sessions.
3. Web and API (reference `web.md`): headers + exact-Origin CSRF, `limit()` buckets, sign-in rate limit in the
   database, Turnstile on mail-sending forms, body caps, owner filters with the first authz test, `security.txt`.
   Verify: the pack's header, cookie, CSRF and authz unit tests pass.
4. Inbound and outbound calls: verifiers from `core/security` for webhooks; `guardedFetch` for configured origins;
   `publicFetch` on a host only for user URLs. Verify: a bad-signature test per provider; no raw `fetch` of a user URL.
5. AI features with tools or effects (reference `ai.md`): at most two of untrusted input, private data, effects in
   one run; authorize each effect as the user. Verify: T2 stub-model tests refuse the forbidden calls.
6. Supply chain (reference `supply-chain.md`): `bunfig.toml` cooldown, explicit `trustedDependencies`, tracked
   `bun.lock`. Verify: `kit doctor` shows no supply-chain finding.
7. Host parts (reference `host.md`): stable `kit-<id>-<env>` user, the hardening drop-in, loopback `HOST`, compose
   hardening. Verify: host-security `--check` shows no new `isolation` item for the app.
8. T2 extras (app-security "Tier deltas"): recent sign-in for keys/export/delete, `audit_log` in the same
   transaction, sealed tokens, hard spend caps. Verify: one test each where the action exists.

## Failure modes

- A cookie set on the parent domain in production: every preview host receives it. Keep it host-only.
- `limit()` used for a strict quota: the binding is approximate per location; strict caps are DB counters.
- A webhook parsed before its signature is checked, or verified over a re-serialized body.
- A redirect followed with the caller's `authorization` header to another host.
- A dependency added with a new `trustedDependencies` entry nobody reviewed.
- A control bolted onto one product by hand instead of the template: the next product misses it.
