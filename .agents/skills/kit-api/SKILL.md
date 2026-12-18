---
name: kit-api
description: Use when adding API routes, public APIs, keys, limits.
---

# kit-api

Use when you add a procedure or route, open an API to outside consumers, issue API keys, or add idempotency or rate
limits. Rules: `kit/core/docs/standards/appcore.md` (API). Existing error bodies, pagination and key schemes stay.

## 1. First-party API

- oRPC on `/rpc` (`server/lib/orpc.ts`, `router.ts`): typed procedures the website, app and native clients call.
- Webhooks, auth, health and licence stay plain routes.
- Authorization inside the procedure: read the scope with `resolveScope` (skill `kit-data`), never from input.

## 2. Public API (only with an outside consumer)

1. List the procedures to expose: an allowlist, never the whole router. Account, admin and billing procedures stay
   private.
2. Mount them through the oRPC OpenAPI handler at `/api/v1`; commit the generated `openapi.json`; the compat gate
   diffs it (a removed field or route fails).
3. Errors: `problem(status, code, detail)` of `server/lib/public-api.ts` (RFC 9457 `application/problem+json`, a
   stable `code`). Lists: `{ items, nextCursor }` with an opaque cursor (`encodeCursor` / `decodeCursor`).
4. Money and side-effect POSTs take `Idempotency-Key`: `claimIdempotency` stores (principal, operation, key,
   payload hash, state) atomically; pending -> 409, another payload -> 422, done -> the stored response.
5. Rate limits: the Worker rate-limit binding (Bun: a counter in the store), `rateLimitHeaders` sets
   `RateLimit` / `RateLimit-Policy`; 429 carries `Retry-After`. Never a process-memory counter for spend.
6. Keys for new apps: the better-auth API-key plugin (opaque, hashed, per-key limits from the plan). Show a key
   once; store only its hash.
7. Automation nodes (n8n, Zapier, Make): one versioned client on `/api/v1`, a credential test call, stable trigger
   ids, polling checkpoints, idempotent writes.

## 3. Tests

A test per public procedure: allowed for its scope, denied for another tenant, problem body shape, idempotent
replay, 429 headers. Use the fake transport; never a live third-party call.

## Not built

A shared API SDK, GraphQL or tRPC, generated client SDKs, mirroring `/rpc` publicly, rewriting old error bodies.
