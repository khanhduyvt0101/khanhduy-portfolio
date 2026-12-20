---
name: kit-stack
description: Use when keeping or swapping a layer of the default stack.
---

# kit-stack

Use when a product is created or adopted, when a pack is added, or when the user wants another provider or
library for one layer (auth, web framework, hosting, database, payments, email, git host, agent host, ...).
The default stack, with versions, reasons, prices and common alternatives: `kit/core/docs/STACK.md` (`docs/STACK.md` in a kit checkout).

Two facts to tell the user before they choose:

- Nothing in the kit forces a layer. The CLI, gates, runner and updates work with any of them.
- Packs are built and tested only on the default stack. A swap is work the agent does in the product, guided by
  this skill. There is no template code and no test for an alternative.

Prices and commands of vendors change. Before advising or acting, open the vendor's current pricing page and
the tool's current official docs or `--help`. Never quote either from memory.

## Steps

1. **Ask, never decide.** Show the layers of `kit/core/docs/STACK.md` that the product's platforms use and ask: keep the
   default, or swap which layer for what? No answer means keep. Check: the answer is written in the session.
2. **Keep:** nothing to do here. Continue with the calling skill.
3. **Swap, one layer per change.** Read the seam of that layer in the table below and the package `AGENTS.md`.
   List the files you will replace and the things that must keep working. Show the list to the user.
4. Replace the files behind the seam. Keep the function names other files import where you can, so the rest of
   the package does not change.
5. Update the wiring: env names for the new provider in `kit.config.ts` notes and the package `AGENTS.md`; the
   old provider's names removed. Secrets by name only (`kit/core/docs/standards/secrets.md`).
6. Rewrite or replace the tests of that seam if they covered an essential flow or money
   (`kit/core/docs/standards/testing.md`). Do not delete a flow test without a replacement.
7. Record the swap (next section), then run `bun run kit gate full --json`. Check: exit 0, and every item of
   "Must keep working" for the layer is verified once by hand or by a test.

## Seams of the default packs

Paths are the pack defaults under `packages/`; the real ones are in `.kit/manifest.json` (`platforms.<id>.paths`).

| Layer | Files that belong to it | Must keep working after a swap |
|---|---|---|
| Web framework | `website/` (routes in `website/app/routes/`, `website/app/root.tsx`) | watch browser and server events; the feedback widget posting to the feedback route; `website/app/routes/healthz.ts` or an equal health route; `typecheck` and `build` scripts with the same names |
| Hosting / runtime | `server/wrangler.jsonc`, `website/wrangler.jsonc`, `server/scripts/` (`preview.ts`, `deploy.ts`, `smoke.ts`), `server/lib/worker.ts`, `server/lib/scheduled.ts` | scripts `preview`, `deploy:production`, `smoke` under the same names; gradual rollout with automatic rollback, or a health-gated switch (`standards/deploy.md`); cron check-ins to watch |
| Database | `server/lib/get-db.ts`, `server/lib/schema.ts`, `server/drizzle/`, `server/drizzle.config.ts`, `server/test/support/test-db.ts` | one migration per change with a restore point before it; an own database per test worker |
| Client <-> server calls | `server/lib/router.ts`, `server/lib/orpc.ts`, the `/rpc` mount in `server/lib/create-app.ts`, `client/src/lib/api.ts` | inputs validated with the `util` zod schemas; signed-out calls refused; `server/test/orpc.test.ts` or its replacement passes |
| Auth | `server/lib/create-auth.ts`, `server/lib/session-user.ts`, `website/app/routes/sign-in.tsx`, `website/app/routes/account.tsx` | `sessionUser` still returns the user id (the feedback route and watch identify calls use it); `server/test/auth-session.test.ts` or its replacement passes |
| Payments, web (default: Stripe) | `server/lib/stripe.ts`, `stripe-api.ts`, `create-checkout.ts`, `stripe-webhook.ts`, `record-order.ts`, `license-store.ts`, `license-keys.ts` in `server/lib/`, `server/scripts/stripe-catalogue.ts`, `website/app/routes/pricing.tsx` | webhook signature check; an order is recorded once per payment; automatic tax on every checkout; licence keys validate, revoke on full refund or lost dispute (`/api/license-keys/*`, the mac pack's `LicenseService`); `test/stripe-webhook.test.ts` and `test/license-keys.test.ts` or their replacements pass |
| Email | `server/lib/send-email.ts`, `server/lib/emails/` | transactional only; production sends, every other environment captures; each send is reported to cashbook |
| Payments, mobile | iOS: `Sources/Billing` (interface) and `Sources/BillingRevenueCat` in the app's Swift package. Android: `app/src/main/kotlin/billing/` | the `Billing` interface the app calls stays as it is; iOS: a pending purchase answers `PurchaseOutcome.pending` and `updates()` follows renewals, refunds and other devices. A StoreKit 2 adapter is the product's own swap (the Kit ships and tests only RevenueCat) |
| Desktop licences and updates | `Sources/Licensing`, `Sources/Updates` in the Mac app's Swift package | the offline grace period of the licence check; signed updates |
| Bot | `bot/src/main.ts`, `interactions.ts`, `registration.ts`, `commands/` | `bot/src/health.ts`; the lease that keeps one active slot; the cashbook guard in `bot/src/cashbook.ts` |
| Service deploy | `deploy/`, `compose.yaml`, `Dockerfile`, `scripts/deploy.ts`, `scripts/verify.ts` in the package | the readiness route; two slots with a health-gated switch and switch-back |
| Errors and analytics | `server/lib/watch-config.ts`, the `Telemetry` target, `kit/core/watch/` | one owner for errors, events, signals and issue state, with an API the runner and the hub can read (`standards/data-ownership.md`); `kit context` reports a missing service, it does not fail |
| Feedback reports | `kit/core/feedback/` (client) and the report route the pack mounts; the service is `services/feedback` in the kit | reports reach one service with a status; signals stay watch events; production sends, other environments capture |
| Cost guard | `server/lib/cashbook.ts`, `src/cashbook.ts` in bot and service, `kit/core/cashbook/` | a budget check before every paid call and one owner for money data |
| Format and bug-catching rules | `biome.json`, `kit/core/config/biome.base.json`, pre-commit, the optional edit hook | they run at pre-commit (and on edit) only and never block a gate; typecheck stays in the gates |
| Git host | nothing in the templates | branches, tags `<kit name>@x.y.z` readable from the upstream, a review step if the company wants one |
| Agent host (default: Hermes Agent) | `autopilot.agent.command` in `kit.config.ts`, `.kit/agent-host.md` (skill `kit-agent-host`); optional per-tool files `.claude/settings.json`, `CLAUDE.md` | `AGENTS.md` is what the agent loads; the agent runs `gate:fast` before it finishes; secret files are not read; one non-interactive command per autopilot run |

Always, whatever the layer: the four gate names (`gate:fast`, `gate:full`, `gate:deploy`, `gate:extended`), the
product id as the only identifier, and the contract test of every core module you did not remove.

## Alternatives and their triggers (app core)

An alternative is right only when its trigger holds (`kit/core/docs/standards/appcore.md`); otherwise keep the
default. Layer by layer (database, API, auth, payments, jobs, AI, ...): `references/alternatives.md`.

## Record the swap

Add one line per swapped layer to `.kit/customizations.md`, in this shape, so the agent doing the next
update can read it:

```
- stack/<layer>: <default> -> <replacement>. Why: <reason>. Files: <paths replaced>. Skip change notes for: <default's name>.
```

When a later kit makes your replacement the default (the web payments default moved to Stripe), delete that line,
apply the new default's change notes and drop your own copy where the default now covers it.

If a core module is no longer used (for example `kit/core/cashbook`), say so on the same line; do not delete the
module's files unless the user asks, since a deleted core file is reported as drift.

If the product implements a platform without a Kit pack, opt into manual review for its notes by listing the pack
ID in `kit.config.ts` under `update.replacedPlatforms`. The Kit does not add the pack or guess whether its intent
applies. To correct a note that an earlier update already skipped, opt into `update.reviseSkippedNotes`.

On the next `kit update --plan --json`, for each change note:

- It names a layer you swapped and only fixes the default provider's code: `kit update --skip <id> --reason
  "stack/<layer> swapped"`.
- It names a swapped layer but its intent is general (a security fix, a changed contract): apply the intent to
  the replacement, then `kit update --done <id>`.
- Unsure which: stop and ask.

## Cost of a layer

- Every paid provider has a budget in cashbook and a hard spending cap set at the provider itself; review both
  monthly as usage grows. Before adopting a paid tool estimate its unit cost, start on the free tier and pay
  only after measuring its value. Watch test spend on paid APIs.
- Something looks expensive: measure its real monthly cost (the provider's usage and billing data, cashbook),
  then compare cheaper equivalents (the host you already use, free tiers, your own machines) before deciding.

## When not to use the kit CLI

Reading the seam, comparing providers, debugging the replacement: do it directly. The CLI only records the
result (`gate`, `update --skip`, `update --done`).

## Stop and ask

- Before creating an account, entering payment details, or anything that costs money.
- Before a swap that moves user data, payments history or a production database.
- When the replacement cannot keep an item of "Must keep working".
- When the user wants two layers swapped at once: do them as two changes.
- After two failed fix rounds on `gate:full`.
