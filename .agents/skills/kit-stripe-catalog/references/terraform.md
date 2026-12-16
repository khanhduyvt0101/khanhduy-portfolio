# Stripe catalog in Terraform: example and verified behaviour

Check the provider's current docs and registry page before copying: resource names and attributes change between
minor versions. The behaviour below was observed on a sandbox (`docs/status/verified/stripe-catalog-terraform-sandbox.md`).

## Example `infra/stripe/main.tf`

```hcl
terraform {
  required_providers {
    stripe = {
      source  = "stripe/stripe"
      version = "~> 0.4.0" # pin a minor; upgrades are their own change
    }
  }
}

provider "stripe" {} # key from the environment, never here

variable "pro_monthly_cents" {
  type    = number
  default = 2900
}

resource "stripe_product" "pro" {
  name     = "Pro"
  metadata = { catalogue = "acme:pro" }
}

resource "stripe_price" "pro_monthly" {
  product             = stripe_product.pro.id
  currency            = "usd"
  unit_amount         = var.pro_monthly_cents
  tax_behavior        = "exclusive"
  lookup_key          = "acme_pro_monthly"
  transfer_lookup_key = true # a replacement price takes the key over
  recurring { interval = "month" }
  metadata = { catalogue = "acme:pro_monthly" }
}

resource "stripe_billing_meter" "api_calls" {
  display_name = "API calls"
  event_name   = "acme_api_call"
  default_aggregation { formula = "sum" }
  # Declare both blocks explicitly (see "Provider pitfalls").
  customer_mapping {
    event_payload_key = "stripe_customer_id"
    type              = "by_id"
  }
  value_settings { event_payload_key = "value" }
}

output "pro_monthly_lookup_key" { value = stripe_price.pro_monthly.lookup_key }
```

Adopting objects made earlier (Dashboard or the web pack's catalogue script): one `import` block per object with
its id, the matching `resource` block, then a plan must say "N to import, 0 to add, 0 to change".

## What a change does (observed)

| Change in `.tf` | Plan | In Stripe |
|---|---|---|
| New product, price, meter | add | created |
| Price amount, currency or interval | replace (destroy then create) | new price; old price archived; lookup key moved to the new price with `transfer_lookup_key` |
| Product name, description, metadata | update in place | updated |
| Remove a product or price block / destroy | destroy | product and price archived, not deleted |
| Remove a meter block / destroy | destroy | meter deactivated; it stays listed as inactive |
| Object created outside Terraform, `import` block | import | nothing changes; Terraform owns it from now on |

Subscriptions on a replaced price keep billing the old price. Moving them is a migration the owner approves,
done with the Stripe API or Dashboard tools, never by this catalog.

## Provider pitfalls

- A billing meter declared without `customer_mapping` fails right after create ("block count changed from 0 to
  1"), leaves the resource tainted and every next apply creates another meter (the old one is deactivated).
  Declare `customer_mapping` and `value_settings` explicitly.
- Saved plan files and state hold sensitive values in plain text (the webhook endpoint `secret` is returned only at
  creation and kept in state). Store them like the key of that environment.
- Billing v2 resources (pricing plans, rate cards) need a private preview and an older provider line; do not mix
  them into a product's catalog without the owner's yes.
- The provider also manages customers, subscriptions, invoices and payment objects. Those are business data, not
  catalog: never manage them here.
