# Web attribution: first and last touch to user, order and app install (note 0.2.0-attribution-first-last-touch)

Verified: a product rendered with the web pack passes typecheck of util, server, website and client and the
server tests: `attribution` (touch parsing, both cookies, legacy cookie, click id kept out of events, `/go`; one
flow through the whole Worker: tagged visit cookies -> magic-link sign-up -> `user:` row -> checkout from another
browser carries the stored touches in the Polar metadata -> signed `order.paid` -> `order:` row ->
`signed_up` / `checkout_started` / `purchase_completed` at a fake ingest with both touches and time to buy;
app claims by hand-off id, Play referrer, same network, Search Ads token, organic and invalid input).

Not verified: the server-set touch cookies surviving more than 7 days in a real Safari (they are set HttpOnly by
the site's own Worker for that reason; a real Polar sandbox checkout is verified, see
`verified/attribution-real-polar-sandbox-checkout-carries-both-touches.md`), the Apple AdServices API answer in
production, the Play install referrer reaching the claim, and `cf-connecting-ip` stability between a desktop
download and its first launch.
