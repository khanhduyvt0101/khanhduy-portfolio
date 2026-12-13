# Attribution: a real Polar sandbox checkout carries both touches to the order and `purchase_completed` (notes 0.2.0-attribution-first-last-touch, 0.2.0-attribution-server-cookies)

Verified on a product rendered with the web pack (API Worker and website under local dev, the API reachable by the
provider through a temporary tunnel; Polar SANDBOX organization, no real money):

1. `GET /go/reddit/launch/post-1209` -> 302 to `/?utm_source=reddit&utm_campaign=launch&utm_content=post-1209&kgo=1`.
2. `POST /touch` (website Worker) for that visit -> two `Set-Cookie` (`first_touch`, `last_touch`), each `HttpOnly`,
   `SameSite=Lax`, `Max-Age=7776000`; a later Google Ads visit (`gclid`) -> only `last_touch`; `Sec-GPC: 1` -> none;
   another origin -> 403.
3. Magic-link sign-up with those cookies -> `user:` attribution row (origin `cookie`) and `signed_up` with
   `first_touch_*` (reddit / launch / post-1209 / go) and `last_touch_*` (google-ads / brand / gclid).
4. `POST /api/billing/checkout` -> a real sandbox checkout whose metadata holds both touches plus the click id value.
5. The checkout paid in sandbox (Stripe test token, 3-D Secure attempted) -> the provider's real `order.paid`
   webhook -> 200, `billing_order` paid, `order:` attribution row (origin `metadata`, click id kept server-side) and
   `purchase_completed` in watch with `order_id`, `amount_cents`, both touches, `time_to_buy_s` and `signup_to_buy_s`.
6. The Hub Analytics read of that watch project lists the sale as `reddit/launch -> google-ads/brand`, post
   `post-1209`, via `/go`.

Cleaned up: the order refunded in sandbox (the `order.refunded` webhook answered 200), the temporary webhook endpoint
deleted, local servers and the tunnel stopped, local secrets file removed.
