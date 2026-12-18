# Stripe catalog in Terraform: sandbox run of skill kit-stripe-catalog (now kit-billing `references/stripe-catalog-terraform.md`)

Ran 2026-12-16 on one product's Stripe sandbox (test-mode secret key injected from the secrets tool, never printed),
Terraform 1.17.3, provider `stripe/stripe` 0.4.0, workspace `sandbox`, parallelism 2.

Verified:
- The example in `skills/kit-billing/references/terraform.md` validates, applies (product, monthly price
  with lookup key, billing meter), and the next plan shows no changes.
- Renaming a product is an in-place update.
- Changing a price amount replaces the price: the old price is archived (`active: false`), the lookup key moves to
  the new price with `transfer_lookup_key`.
- An `import` block adopts a product created through the API: "1 to import, 0 to add, 0 to change", then no changes.
- Destroy archives products and prices and deactivates meters; nothing is deleted.
- Provider bug: a meter without an explicit `customer_mapping` block fails after create and is tainted; each later
  apply makes a new meter. Declaring `customer_mapping` and `value_settings` fixes it (reference "Provider pitfalls").
- State file holds no API key; the webhook endpoint `secret` attribute is marked sensitive and stored in state.

Not verified: a live-mode apply (operator path), webhook endpoint and portal configuration resources, remote state
backends with locking, provider upgrades past 0.4.x.
