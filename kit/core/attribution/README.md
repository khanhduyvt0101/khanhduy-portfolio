# attribution

Where a person came from, kept from the first visit to sign-up, app install and purchase: first and last touch
(channel, medium, campaign, content = post id, term, ref, referrer, landing, click id type), their cookies, event
properties (`first_touch_*` / `last_touch_*`), checkout metadata, `/go/` links. Rules: `kit/core/docs/standards/tracking.md`
rule 11. Pure TypeScript with no imports: browsers, Workers, Bun, Node.

## Use

Import from the module instead of copying it (the web pack's `util/lib/attribution.ts` re-exports it):

```ts
import { readTouches, touchMetadata, touchProps, goLink } from "../kit/core/attribution/src/index.ts";

const touches = readTouches(request.headers.get("cookie"));
track("signed_up", { ...touchProps(touches) });               // event props
checkout.create({ metadata: { user_id, ...touchMetadata(touches) } }); // payment metadata
goLink("example.com", { channel: "youtube", campaign: "launch", postId: "dQw4w9WgXcQ" });
```

### `/go` and `/touch` on a custom site (not the web template)

`attributionResponse(request, opts)` answers both routes (`Request` -> `Response`, `null` for any other path), so a
custom site mounts them instead of porting the code:

```ts
import { attributionResponse } from "../kit/core/attribution/src/index.ts";
const opts = { ownDomain: "example.com" };                       // registrable domain: app/API hosts share cookies
// Worker / Bun.serve:  const r = await attributionResponse(request, opts); if (r) return r;
// Hono:                app.use("*", async (c, next) => (await attributionResponse(c.req.raw, opts)) ?? next());
// Node / Express:      app.use(nodeAttribution({ ...opts, trustProto: true }));   // from "./src/node.ts"
```

- `GET /go/<channel>[/<campaign>[/<post id>]][?to=/path]`: 302 with `utm_source/medium/campaign/content` + `kgo=1`
  (any channel, never a bare page), and the HttpOnly `first_touch` (only when absent) + `last_touch` cookies on
  `Domain=<ownDomain>`, 90 days. Crawlers get the redirect without cookies.
- `GET /go/<code>`: a per-post short code (one segment, not a channel in `GO_CHANNELS`, matching `/^[a-z]{3,16}$/`)
  lands with `utm_source=video&utm_medium=social&utm_campaign=code&utm_content=<code>&ref=<code>`; option
  `codes: {campaign, source, medium, pattern, channels}` or `codes: false`. `goLink` writes a lone channel that
  looks like a code as `/go/<channel>/`.
- `onClick(click, request)`: called per trackable click with the `link_clicked` properties (`code?`, `utm_*`,
  `path`); the web template sends them with its server `track`.
- `POST /touch` `{url, referrer}` (same-origin) sets the same cookies; `DELETE /touch` clears them (opt-out).
- Coming back from a payment, checkout or sign-in page sets no touch, tagged or not (`touchFrom` returns `null`), so
  the real source stays the last touch. Default list `RETURN_HOSTS` (hosted checkouts and billing portals of Polar,
  Stripe, Paddle, Lemon Squeezy, RevenueCat web paywalls, PayPal, Google Pay, plus Google and Apple sign-in; a host
  covers its subdomains, e.g. sandboxes). `returnHosts` replaces it (`[...RETURN_HOSTS, "pay.example"]` extends it);
  `ownHosts` names the product's hosts outside `ownDomain`. Both are options of `touchFrom` (5th argument),
  `touchCookies` and the server handlers; give the page's `touchFrom` call the same values.
- Options: `allowed(request)` = the site's consent rule (default: no cookie under Do Not Track / Global Privacy
  Control; the redirect still keeps the UTM tags); `names: {first, last}` for a site that already has its own cookie
  names; `landing(go)` for a product's slug mapping when there is no `?to=`; `goPrefix`, `touchPath`.
- A client-side opt-out switch cannot be seen by the server: on a landing with `kgo=1` and analytics off, the page
  calls `DELETE /touch` (template `website/lib/telemetry.ts`).
- Verify in production: `curl -sI 'https://<site>/go/qa-test/qa-wf/qa-1'` -> 302, `Location` keeps the UTM tags,
  `set-cookie: first_touch=...; HttpOnly` and `last_touch`.

### Carry the touch through redirects (auth, OAuth, checkout)

Every auth, OAuth and checkout redirect that leaves the site carries the touch, and the return restores it, because
the browser that comes back may have no touch cookies. Products with custom auth or checkout MUST use these:

```ts
const t = readTouches(request.headers.get("cookie"));
authorizeUrl.searchParams.set("state", withTouchState(csrfState, t));   // OAuth install / sign-in
const { state, touches } = splitTouchState(query.state);                 // callback: verify `state` exactly as before
callbackURL = withTouchParam(callbackURL, t);                            // magic link, checkout success_url, deep link
const carried = touchesFromUrl(request.url);                             // on return
track("signed_up", { ...touchProps(mergeTouches(readTouches(cookie), carried)) });
for (const c of restoreTouchCookies(cookie, carried, { host, ownDomain, secure, allowed })) headers.append("set-cookie", c);
```

- Wire format (Python services use the same): `encodeTouches` = base64url of
  `f=<encodeURIComponent(serializeTouch(first))>&l=<...last>`, at most 700 characters (drops the last touch, then the
  click id, then referrer/landing/click when longer); state `<state>~kt.<value>`; URL parameter `kt`.
- `decodeTouches` never throws (junk -> `{}`); every field is cut to codes by `parseTouch`. `splitTouchState` gives
  back the original state byte for byte. `restoreTouchCookies` writes only missing cookies (never over a first
  touch) and nothing when `allowed` is false. `carryResponse` (also inside `attributionResponse`) answers a page
  visit with `?kt=`: restores missing cookies, 302 to the page without `kt`.
- The carried touch is attribution only: never an auth input, no personal data.

A product that had its own copy: replace the copy's body with `export * from "<path>/kit/core/attribution/src/index.ts";`
and keep product-specific helpers next to it. Native apps: the claim helpers ship with the ios/mac/android packs
(`InstallAttribution`). Contract test: `contract.test.ts`.

Codes: channel/medium/campaign/term/ref are lowercase `[a-z0-9._-]` (40); content keeps its case (`[A-Za-z0-9._-]`, 80)
because post and video ids are case-sensitive; referrer/landing are lowercase paths (80).
