# Web first touch and `/go` links (note 0.2.0-web-first-touch)

Verified: a product rendered with the web pack passes `kit gate full` (typecheck of util, server and website,
server tests incl. `attribution`: cookie round trip, UTM/ref/referrer codes, `/go` refuses other hosts) and
`kit doctor`.

Not verified: the cookie in a real browser (opt-out, Do Not Track, Global Privacy Control, the domain attribute
on a preview slot), the better-auth hook context carrying the verify request's cookie on a real magic-link sign-up,
and Stripe returning the metadata on the paid Checkout Session in production.
