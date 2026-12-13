# Payments against the real provider

The web template's checkout and Polar webhook (`platforms/web/template/server/lib/`) ran end to end against the
provider's SANDBOX on 2026-12-08 (checkout with a test card, signed `order.paid` and `order.refunded` webhooks,
order paid then refunded: `docs/status/verified/full-web-product-on-cloudflare-end-to-end-throwaway-product-torn-down-after.md`).
No product of the kit's authors runs the template's webhook file unchanged (checked 2026-12-08): their live
checkouts use each product's own code. Not run: a LIVE checkout with real money and its revenue in cashbook
(the sandbox run booked its order as revenue, fixed by note 0.2.0-web-sandbox-not-revenue).
