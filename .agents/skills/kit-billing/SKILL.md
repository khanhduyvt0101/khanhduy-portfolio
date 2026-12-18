---
name: kit-billing
description: Use when adding payments, plans, webhooks or credits.
---

# kit-billing

Use when a product starts charging, adds a plan, a webhook handler, store purchases, credits or an entitlement
check. Rules: `kit/core/docs/standards/appcore.md` (billing) and `tracking.md` rule 3 (money events). Shipped
contracts (store product ids, payment lookup keys, promised refund rules) never change.

## 1. Plans and catalog

- One `plans.ts` table per app: plan key, price lookup key, interval, trial days, features. Code reads prices by
  lookup key, never by id.
- The catalogue is a spec module `stripe-catalog.ts` (products by metadata tag, prices by lookup key, tax codes,
  portal, webhook endpoint; `catalogFromPlans()` builds it from `plans.ts`), run with `kit stripe catalog plan`
  (0 changes = in sync; `--check` fails otherwise) and `kit stripe catalog apply` (idempotent; a changed price is
  replaced and its lookup key moves; live needs `--yes`). Moving an old script onto it: copy its tag key and
  lookup keys exactly, then `plan` against live must show 0 changes before the script is deleted. Meters, several currencies or tiers, coupons, several accounts or a catalog reviewed as
  a diff: Terraform, `references/stripe-catalog-terraform.md` (+ `references/terraform.md`). Never both on one
  object.
- One payment-provider account per product, the company as merchant, tax handled by the provider; REST with a
  pinned API version. Keys through the secrets tool; agents get sandbox keys only.

## 2. Webhook handler (exact rule)

Code: `core/billing` (`checkStripeEvent`, `applyOnce` + `claimInsert`, `pendingEffectInsert`); README there.

1. Verify the signature, the account and livemode; a test-mode event in production is rejected (and the money
   events of test mode carry `is_internal: true`).
2. In ONE transaction: insert the claim row (provider, account, environment, event id; unique), apply the local
   effects (order, grant, credits), set the done-mark. A duplicate claim returns 200 with no effect; a failure rolls
   everything back and answers 5xx so the provider retries.
3. External effects (mail, licence issue, cashbook booking): write resumable pending work in the same transaction
   before the 2xx, key each effect by a stable business key, mark it done only after it succeeded.
4. Every effect is idempotent by the provider object id (invoice, charge, subscription), not the event id.
5. Money events go out from the handler only, once each, keyed by `moneyUuid` (skill `kit-tracking` section 2).
6. Replay tests (fixtures of real payloads, no live calls): duplicate delivery, two concurrent deliveries,
   a crash between claim and effect, reversed order (refund before payment), two events naming one order.
   Check: 0 lost and 0 double grants or bookings.

Handle the product's own events, including asynchronous payment success or failure and dispute opened/closed. Keep
snapshot events (no thin-event migration).

## 3. Grants and `can()`

Code: `core/billing` `GRANTS_SQL`, `grantUpsert` (rejects stale events in SQL), `can()`, `revenueCatGrant()`.

- One `grants` table: `source` (stripe | revenuecat | license | stars | shopify | manual | ...), `source_grant_id`,
  `scope` (from `resolveScope`), `feature` or `plan`, `state`, `starts_at`, `ends_at`. One `can(scope, feature)`
  reads it; never scatter plan checks.
- Grant only on a paid status or an explicit free grant. Reject stale events by provider time. A partial refund
  keeps access unless the product's policy says otherwise; a store transfer moves the grant.
- Trials: web `trial_period_days` per plan; stores: intro offers.

## 4. Store purchases (iOS, Android)

RevenueCat behind the app's `Billing` module; its webhook writes `grants` (scope = the app-user id when the app has
no account). Keep the RevenueCat identity, the verified store fallback and restore; test upgrades against existing
local state.

## 5. Credits and usage

Code: `core/billing` `topUp` / `reserve` / `settle` / `release` (statements for one transaction).

Prepaid credits with an atomic reserve -> settle per billable operation (one conditional update that fails when
the balance is short), released on failure. Never read a balance and charge in two steps. Post-paid meters only for
B2B; platform money paths (agent payments, actor pay-per-event, platform currencies, marketplace billing) only
where the platform forces them, each as a `grants` source.

## 6. Refunds

No shared refund module and no fleet rule: each product follows its own published policy (terms page) and existing
promises to past buyers. A refund happens through support's verified-purchase path or the provider's dashboard;
the webhook then sends `purchase_refunded` and updates grants. Disputes are answered in the provider's tools.

## Stop and ask

Before a live catalog apply, a price replacement that moves subscribers, a change to a shipped lookup key or store
product id, or anything that charges real money.
