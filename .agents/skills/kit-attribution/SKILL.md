---
name: kit-attribution
description: Use when tagging outside links, /go links or touch carry.
---

# kit-attribution

Use when you place a link to the product outside it, add a sign-up, OAuth or checkout path, wire app installs to
the website touch, or set up the search-numbers collector. Rules: `kit/core/docs/standards/attribution.md`.
Attribution cookies are set for everyone without a consent prompt and never under GPC, Do Not Track or the opt-out
switch (`tracking.md` rule 15).

## Channels: UTM tags, `/go` links, first touch

Every link to the product that you place outside it carries a tag, so the growth review can count people per
channel (`attribution.md` rule 1). All values lowercase, short codes:

| Parameter | Value |
|---|---|
| `utm_source` | where the link sits: `youtube`, `instagram`, `x`, `reddit`, `hn`, `producthunt`, `newsletter`, ... |
| `utm_medium` | `social` (posts), `social_profile` (bio and profile links), `social_reply` (replies), `email`, `referral` (directories, listings), `paid` (ads) |
| `utm_campaign` | the pipeline or purpose: `launch`, `bio`, `directory`, `comments`, `<format>` |
| `utm_content` | post or variant id when known |

1. Prefer the tracked link `https://<domain>/go/<source>/<campaign>[/<content>][?to=/page&utm_medium=...]`
   (web pack, `app/routes/go.ts`): it redirects to the page with the UTM tags, and only to a page of this site, and
   sets the HttpOnly touch cookies on the same response. A custom site mounts `attributionResponse` of
   `kit/core/attribution` (both `/go` and `/touch`; Node adapter `src/node.ts`) instead of porting the routes.
   On Cloudflare Pages the routes are Pages Functions: the release target sets `functions` and production `verify`
   checks `/go/qa-test` (`status: [302]`) and `DELETE /touch` (`status: [204]`), so a static-only upload rolls back.
   A short code `/go/<code>` (one lowercase word, not a channel like `yt`) is tagged by the handler itself
   (`utm_source=video`, `utm_content`/`ref` = code, `codes.campaign` option) and every click sends `link_clicked`.
2. Test traffic uses `utm_source=qa-test`: the growth funnel and the real-users filter drop it. Links between the
   product's own pages and hosts (blog CTAs, banners, nav, the app's sign-up) never carry `utm_*`: a tagged own-site
   click replaces the visitor's real search or referral touch (`site-health.ts` reports `internal-utm`).
3. Store buttons: Apple `ct=<source>-<campaign>` (with the team's provider token `pt`), Google Play
   `&referrer=utm_source%3D...`. Installs from a store lose the web tag otherwise.
4. Nothing to add for sign-up and purchase: the web pack keeps the first and the last touch in first-party
   cookies (only while tracking is allowed), stores them on the user and the order (server table `attribution`)
   and puts `first_touch_<field>` / `last_touch_<field>` (channel, medium, campaign, content = post id, term, ref,
   referrer, landing, click, go, at) on `signed_up`, `checkout_started`, `purchase_completed` (+ `time_to_buy_s`)
   and `install_attributed`. A product with its own sign-up or checkout spreads `touchProps(readTouches(<cookie
   header>))` into the event and `touchMetadata(...)` into the payment metadata (`util/lib/attribution.ts`); with
   Stripe, `client_reference_id` = user id and the same metadata keys. Post id: put it in `utm_content`
   (`/go/<channel>/<campaign>/<post id>`); posting tools build that link with `goLink(site, {channel, campaign,
   postId})`. The touch cookies are set by the site's own Worker (`POST /touch`, HttpOnly, 90 days even on Safari);
   opting out calls `DELETE /touch`.
   Every auth, OAuth and checkout redirect carries the touch, because the browser that comes back may have no
   cookies (mail link opened elsewhere, in-app browser): the web pack does it for Better Auth (`authWithTouch`,
   server `lib/attribution.ts`: magic link and OAuth `callbackURL` get `kt`, the return restores missing cookies and
   `signed_up` / `signed_in` use `mergeTouches(cookies, carried)`) and for checkout (`success_url` with `kt`, website
   `carryResponse`). A product with its own auth, OAuth install or checkout MUST do the same with the core helpers:
   `withTouchState` / `splitTouchState` (OAuth `state`; verify the returned state exactly as before),
   `withTouchParam` / `touchesFromUrl` (callback, success and deep-link URLs), `mergeTouches`,
   `restoreTouchCookies`; Python services use the same wire format. The carried touch is attribution only, never auth.
5. Apps: website download and Play links go through `handoffLink` (website `lib/api.ts`); the app's first launch
   posts `{install_id, platform, distinct_id, handoff?, install_referrer?, adservices_token?}` to
   `/api/attribution/claim` and sends `x-install-id` on its sign-up request, so the account inherits the touch.
   Store purchases: set the touch as the billing SDK's attribution attributes (media source = channel, campaign,
   ad group = content, keyword = term).
6. Search numbers: set `autopilot.search: { schedule: "daily 04:20" }` in kit.config.ts (a no-agent entry running
   `bun kit/core/autopilot/scripts/search.ts collect`; `command` puts a credential wrapper in front) and reinstall
   the host schedule; the runner's env file carries the variables of `attribution.md` rule 2. Check once with
   `--dry-run`, then find `metric` and `search_row` events in watch and the `search` section of
   `kit context --job blog`. A product whose release is its own command (not the web pack's deploy script) sets
   `autopilot.search.submit` to `search.ts submit --site https://<domain>` (same wrapper): the runner runs it
   after each verified release. A web
   product sets `INDEXNOW_KEY` in the website's production vars so each release submits changed URLs.
7. Verify: open a tagged link in a fresh browser profile, sign up, then find `signed_up` with
   `first_touch_channel` and `last_touch_channel` in the product's project through the read API; after a sandbox
   purchase the order's `attribution` row and `purchase_completed` carry the same touches.
