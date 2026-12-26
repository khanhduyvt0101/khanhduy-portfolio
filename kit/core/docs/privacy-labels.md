# Privacy labels and disclosure (one table, copied by every pack)

Store forms, the Apple privacy manifest and each product's privacy page describe the same telemetry: what the watch
SDKs send (`docs/standards/tracking.md`). Fill them from this file so the store answers, the manifest and the page
never disagree. The default templates enable tracking and session replay with no consent prompt; the privacy page,
the store labels and (Apple apps) one onboarding line disclose what the product actually enables.

| What is collected | Purpose | Linked to the user | Used for tracking across other companies' apps |
|---|---|---|---|
| Product interaction (screens, feature events) | analytics, product improvement | yes, after sign-in (server user id) | no |
| Crash data, other diagnostic data (errors, hangs) | app functionality, fixing bugs | yes, after sign-in | no |
| Performance data (launch time, web vitals) | app functionality | no | no |
| User id (random install id, then the server user id) | analytics, account | yes | no |
| Session replay (where enabled, masked by profile) | fixing bugs, usability | yes, after sign-in | no |

Never collected: IP address (not stored), precise location, contacts, search text, payment card data (masked in
replays; the payment provider's own page), advertising id. With the `open` replay profile, text and images the app
shows on screen can appear in a replay: label them (below) or mark those views masked (cheaper).

## Privacy page (every product)

One telemetry paragraph and one replay paragraph per surface the product ships, the replay one marked
`data-privacy="replay"`. Placeholders: `{Product}`, `{retention_days}` (the telemetry service's replay retention
today), `{settings_path}` (where the usage switch is, e.g. "Settings > Privacy > Share usage data"). The five read
alike on purpose. With the `mask-all` profile replace the third sentence with: "We hide all text, text inputs and
images; recordings show only layout and taps."

- **Website:** {Product} records your sessions on this website to fix bugs and improve the product. A recording shows
  the pages as you saw them, plus your clicks and scrolling. We always hide passwords, one-time codes and payment card
  fields; other text on the page may be visible. Recordings are kept for {retention_days} days and are linked to your
  account after you sign in. They stay on our own servers and are never sold or shared. To opt out, turn off
  {settings_path} or enable Global Privacy Control or Do Not Track.
- **iOS, iPadOS, macOS app:** {Product} records your sessions in this app to fix bugs and improve the product. A
  recording is low-quality screenshots of the app (at most one per second) plus your taps and clicks. We always hide
  passwords, one-time codes, payment card fields, the keyboard and system screens; other text and images may be
  visible. Recordings are kept for {retention_days} days and are linked to your account after you sign in. They stay
  on our own servers and are never sold or shared. To opt out, turn off {settings_path}.
- **Android app:** {Product} records your sessions in this app to fix bugs and improve the product. A recording is
  low-quality screenshots of the app (at most one per second) plus your taps. We always hide passwords, one-time
  codes, payment card fields, the keyboard and system screens; other text and images may be visible. Recordings are
  kept for {retention_days} days and are linked to your account after you sign in. They stay on our own servers and
  are never sold or shared. To opt out, turn off {settings_path}.
- **Windows, Linux desktop app:** {Product} records your sessions in this app to fix bugs and improve the product. A
  recording is low-quality screenshots of the {Product} window (at most one per second) plus your clicks; never your
  screen or other apps. We always hide passwords, one-time codes and payment card fields; other text and images may
  be visible. Recordings are kept for {retention_days} days and are linked to your account after you sign in. They
  stay on our own servers and are never sold or shared. To opt out, turn off {settings_path}.
- **Browser extension:** {Product} records your sessions in the extension's own pages to fix bugs and improve the
  product. A recording covers only the popup, options and side panel; never the websites you visit, your tabs or your
  browsing history. We always hide passwords, one-time codes and payment card fields; other text in the extension may
  be visible. Recordings are kept for {retention_days} days and are linked to your account after you sign in. They
  stay on our own servers and are never sold or shared. To opt out, turn off {settings_path}. {Product}'s use of user
  data complies with the Chrome Web Store User Data Policy, including the Limited Use requirements.

The telemetry paragraph: what is collected (the table above, in plain words), that no IP address is stored, the
retention of events and errors (today's values from the retention table of tracking.md, not the targets), and the
opt-out (the switch, GPC / Do Not Track on the web, any blocker; errors are still reported without an id).

For an iOS or Android app that must not capture private screens, set `replay` to `false` in the product's `KitWatch`
configuration before starting the SDK. A `beforeSend` filter drops data after capture; it is not a switch for the
recorder. Before enabling replay on a sensitive surface, inspect stored test frames using dummy content, including
while lists scroll or stretch and while custom-rendered text is visible. If masking cannot be verified, keep replay
disabled and reflect that in the app's disclosure.

### Web pack: signals, storage and replay

The website's `lib/telemetry.ts` and the app's `src/lib/telemetry.ts` call the Watch browser wrapper. It checks
Global Privacy Control (GPC) and Do Not Track before creating persistent state. Either signal overrides a stored
opt-in: no new persistent Watch ID, analytics events or replay. `setTrackingAllowed(false)` also opts out; error
reporting can continue without a stored ID. This is separate from application cookies such as sign-in.

To configure the Watch ID rather than opt out, the wrapper's `sdk.persistence` accepts `"memory"` instead of
the default `"localStorage+cookie"`. Memory mode keeps the ID in memory; it does not turn off analytics or replay.
The web pack enables replay with `replay: { profile: "open" }`; use `"mask-all"` instead to mask all text,
inputs and images. Both honour `data-watch-mask` and `data-watch-block`. Verify the settings in each shipped web
surface and describe actual behaviour, including any non-Watch integrations, rather than assuming this is the
entire site's data collection.

### Web pack: what Watch stores per browser event

Field inventory of the shipped browser SDK (`kit/core/watch/js/src/browser/index.ts`, `heatmaps.ts`, `vitals.ts`) and
the Watch ingest (`services/watch/server/src/enrich.ts`, `db.ts`), so the telemetry paragraph can name the fields. It
lists what the code stores, not what a privacy page must say; a product adds its own events' properties (`track`
drops email, names and free text: tracking.md rule 5) and anything outside Watch.

| Event | Stored fields |
|---|---|
| Every analytics event | event name, time, random event id; `distinct_id` (random browser id, the server user id after sign-in), `device_id`, `session_id`, window id; release, environment, SDK name and version, `product`; page: URL (`$current_url`, query values of sensitive keys replaced by `[Filtered]`), host, path, referrer and referring domain (`$direct` when none); screen and viewport width and height; browser language; page view id; session entry URL, referrer and campaign values |
| Added by the ingest (browser traffic only) | country (code and name), region (name and code) and city as the CDN resolved them from the address; the raw user agent and from it browser, browser version, OS, OS version, device type (Desktop/Mobile/Tablet) and a bot flag; once per person `$initial_*` copies of the first browser, OS, device, URL, referrer, geo and campaign values. The IP address is dropped (`$ip` deleted, never written); events of server SDKs get no geo or user agent |
| `$pageview` | page title; campaign values in the URL (`utm_*`, `ref`, ad click ids such as `gclid`, `fbclid`, `msclkid`); the previous page's id, path, time on page and scroll depth |
| `$pageleave` | the leaving page's time on page and scroll depth |
| `$autocapture`, `$rageclick` | event type (click, submit); the clicked element and up to 9 parents: tag, classes, id, attributes (never `value`, `style` or handlers; only name, id, class, aria-label and type on sensitive inputs), link target (filtered query), position among siblings; the element's own text (up to 255 characters; none for password, hidden or sensitive inputs, card- or SSN-like numbers dropped) |
| `$$heatmap` | per page URL: click, rage-click and dead-click coordinates, scroll position, whether the target was fixed, a short CSS selector |
| `$web_vitals` | LCP, INP, CLS, FCP and TTFB values with their attribution (target element selector, resource URL with filtered query, timing parts) |
| identify (sign-in) | the new id, the previous anonymous id, the device id; person properties the product passes (scrubbed like event properties) |
| Errors | message, stack, release, tags; page URL (filtered query), referrer and user agent of the request; breadcrumbs. Address-like keys (`ip_address`, `$ip`, `cf_connecting_ip`, ...) are replaced by `[Filtered]` |

Session replay is separate (masked by profile, paragraph above).

## Apple (App Review 2.5.14, `PrivacyInfo.xcprivacy`, App Store Connect)

- **Onboarding line (decided: no banner, no dialog):** one line on the existing welcome or first screen, above its
  continue button, linking the privacy page: "{Product} records your sessions (screens and taps, passwords hidden) to
  fix bugs. Turn off in {settings_path}. Learn more". The same line in Mac App Store and Developer ID builds.
- **App Review note** (keep it ready; paste it when Apple asks, or up front on a first submission): "{Product} records
  in-app sessions (low-rate screenshots of our own app views plus tap positions) to diagnose bugs. Passwords,
  one-time codes, card fields and system views are masked. Data goes only to our own server: no third-party SDK, no
  tracking, not sold. Users are told on the welcome screen and can turn it off at {settings_path}. See the Privacy
  Policy, 'Session recording'."
- **Risk (recorded):** 2.5.14 literally asks for explicit consent; the line plus the switch is disclosure, not
  consent, so rejection risk is low-medium per submission and higher with `open`. If Apple rejects, in this order and
  still without a banner: reply with the note; caption the continue button "By continuing you agree to session
  recording" and start recording after that tap; show a "recording on" mark on the settings row; only then (owner
  sign-off) an inline default-off switch on the welcome screen, or `mask-all` on Apple builds. Never replay in a Kids
  Category or child-directed app.
- **App Privacy answers** (all Linked = yes except performance, Tracking = no, purposes Analytics + App
  Functionality): Usage Data > Product Interaction; Diagnostics > Crash Data, Performance Data, Other Diagnostic Data;
  Identifiers > User ID; with `open` also User Content > Other User Content, plus any category the app shows on
  screen and does not already declare (photos, messages, health, financial) unless those views are masked.
- `NSPrivacyCollectedDataTypes`: `NSPrivacyCollectedDataTypeCrashData`, `NSPrivacyCollectedDataTypePerformanceData`,
  `NSPrivacyCollectedDataTypeOtherDiagnosticData`, `NSPrivacyCollectedDataTypeProductInteraction`,
  `NSPrivacyCollectedDataTypeUserID`, with `open` also `NSPrivacyCollectedDataTypeOtherUserContent`; each `Linked` =
  true except performance data, `Tracking` = false, purposes `NSPrivacyCollectedDataTypePurposeAnalytics` and
  `NSPrivacyCollectedDataTypePurposeAppFunctionality`.
- `NSPrivacyTracking` = false, `NSPrivacyTrackingDomains` empty.
- Required-reason APIs of the SDK: `NSPrivacyAccessedAPICategoryUserDefaults` (`CA92.1`),
  `NSPrivacyAccessedAPICategoryFileTimestamp` (`C617.1`, the disk queue), `NSPrivacyAccessedAPICategorySystemBootTime`
  (`35F9.1`, durations).
- macOS capture reads only the app's own windows: no Screen Recording permission prompt.

## Google Play (Data safety)

App activity > App interactions (optional: the switch), with `open` also App activity > Other user-generated content
(optional); App info and performance > Crash logs, Diagnostics (required: still sent when opted out); Personal info >
User IDs (optional). Collected, not shared, purposes Analytics + App functionality, encrypted in transit. Describe
deletion according to what the product actually does: deleting the account does not automatically erase Watch data.
Watch's property scrub and deletion by event UUID are not a per-person erase. Before promising telemetry deletion,
verify a product-owned process that covers linked identities, events, errors and recordings, and disclose any data
retained and for how long. The onboarding line above, shown on Android too, is the prominent in-app disclosure of
the User Data policy.

## Microsoft Store and Linux stores

A privacy policy URL is required in Partner Center and must also be reachable inside the app (the settings screen
links it). No data-type label: the desktop replay paragraph carries the disclosure. Flathub and Snap: the same URL in
the listing metadata.

## Chrome Web Store (privacy practices)

"No host-page data": replay runs only on the extension's own pages, never in content scripts, and the extension never
sends a host page's URL, title or content. Tick User activity and Personally identifiable information (user id); with
`open` also Website content or Web history if the extension's pages show page titles, URLs or page text (or mask those
views). Certify not sold, single purpose, not for creditworthiness; the Limited Use sentence is in the extension's
replay paragraph. Bundle the SDK (no remote code). Firefox: check Mozilla's data-collection manifest declaration first.
