# Payments against the real provider

The web template's Stripe checkout, webhook and licence keys (`platforms/web/template/server/lib/`) are verified by
the server tests against a faked Stripe API and locally signed events (`server/test/stripe-webhook.test.ts`,
`server/test/license-keys.test.ts`). Not run from the template itself: a test-mode Checkout end to end (real session,
Stripe Tax, real webhook delivery, order recorded, key mailed, refund), the catalogue script against a real account,
a LIVE checkout with real money and its revenue in cashbook. Each product proves the test-mode end to end when it
adopts the template.
