---
name: kit-stripe-catalog
description: Use when a product keeps its Stripe catalog in Terraform. Plan, sandbox, live.
---

# kit-stripe-catalog

Keep a product's Stripe catalog (products, prices, coupons, entitlement features, billing meters, tax rates,
portal configuration, webhook endpoints) as code with Stripe's official Terraform provider (`stripe/stripe`).
Agents author the `.tf` files and the plan; they never operate the live account. Example files and the
provider's verified behaviour: `references/terraform.md`.

## Pick one source of truth first

- The web pack already ships `server/scripts/stripe-catalogue.ts`: plans from the one plan table, lookup keys,
  portal and webhook endpoint, idempotent. One-time and simple monthly/yearly plans: keep it; this skill is not
  needed.
- Use this skill when the catalog outgrows that script: billing meters, several currencies or tiers, coupons and
  promotion codes, entitlement features, several Stripe accounts, or an owner who wants the catalog reviewed as
  a diff.
- Never let both manage the same object. Moving over: import the objects the script made (Terraform `import`
  blocks by id) and keep the plan table as the place prices are read from in code (lookup keys, not ids).

## Layout (in the product repo)

| Path | Holds |
|---|---|
| `infra/stripe/*.tf` | provider pin, resources, variables, outputs (lookup keys and ids the code reads) |
| `infra/stripe/.terraform.lock.hcl` | provider checksums: committed |
| `infra/stripe/README.md` | which account, which environments, who applies live, where state lives |

Ignore in git: `.terraform/`, `*.tfstate*`, saved plan files. State and saved plans hold secret values (the
webhook endpoint's signing secret lands in state in plain text): they live outside the repo, in a private,
locked, backed-up location per environment (`storage.md`), readable only by whoever holds that environment's key.

## Rules

1. Pin the provider to a minor version and commit the lock file; a provider upgrade is its own change with its
   own sandbox plan. Read the provider's current docs and changelog before using a resource.
2. One state per Stripe environment (sandbox, live), never shared. The key decides which account and mode is
   changed, the state only remembers: before every plan, check that the key's mode matches the environment
   (a test key for sandbox, a live key for live) and stop on a mismatch.
3. Keys come from the environment through the secrets tool, never from `.tf` files, variables files, argv or
   logs (`secrets.md`). Agent runs get a sandbox key only. A restricted key with write on the catalog resources is
   enough.
4. Every object carries `metadata.catalogue = <product id>:<key>`; every price a lookup key with
   `transfer_lookup_key`, so code reads prices by lookup key and a replaced price takes the key over.
5. Prices are immutable: changing an amount, currency or interval replaces the price (the old one is archived,
   never deleted). Existing subscriptions stay on the old price; moving them is a separate, owner-approved
   migration, never a side effect of a catalog change. Say so in the PR when a plan replaces a price.
6. Nothing in Stripe is really deleted: a destroy archives products and prices and deactivates meters. A plan
   that destroys a live object needs the owner's yes in the PR.
7. Lower parallelism (2-5) for Stripe's rate limits; the sandbox limit is lower than live.

## Flow

1. Agent (any trust): edit `infra/stripe/*.tf` on a branch. Format and validate.
2. Agent: plan against the sandbox state with the sandbox key, apply it to the sandbox, then plan again: the
   second plan must show no changes (a provider that reports drift right after its own apply is a bug: pin
   around it or declare the field, see the reference). Run the product's checkout and webhook tests against the
   sandbox when prices or webhook events changed.
3. Agent: open the PR with the sandbox plan summary (adds, changes, replaces, destroys, each object by address)
   and the live plan summary when the run may read the live state. No values of secrets in the PR.
4. Gate and review as usual; merge.
5. Operator path only (a person, or a job running at operator trust, never a job fed by outside text): from
   the merged main, plan live with the live key, check that it equals what the PR described, then apply that
   saved plan. A plan that differs from the PR stops and goes back to step 1.
6. After a live apply: plan again (no changes), record the change in the product's release notes, and let
   watch see the first real checkout on a new price.

## Checks

- Terraform is not part of `kit gate`: the gate stays vendor-free. A product that wants it adds a format check
  and validate (no key needed) to its own check script.
- A product's doctor does not read Stripe: drift is found by the next plan. A weekly read-only plan on the live
  state with a restricted read key is optional; a non-empty plan becomes an issue for the owner, never an apply.

## Never

- Apply live from a branch, from a PR job, or from a run below operator trust.
- Keep state, saved plans or keys in git, in the PR, in a prompt or in a log.
- Hand-edit in the Dashboard an object Terraform owns (the next apply reverts it); change the `.tf` instead.
- Use Terraform to migrate live subscriptions in bulk.
