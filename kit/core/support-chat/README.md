# support-chat

Live chat with the support desk on the product's websites (desktop and mobile browsers, including web app clients
served in the browser). The desk is a self-hosted [Libredesk](https://github.com/abhinavxd/libredesk) with one
live chat inbox per product. Native mobile and desktop apps do not get chat: they keep their in-app feedback.

One component, mounted once; products never call the desk themselves:

| Path | Import | What |
|---|---|---|
| `src/contract.ts` | `@kit/support-chat` | `SUPPORT_CHAT_PATH` (`/api/support/chat`), `ChatConfig`, cookie names, upload limits. No dependencies |
| `src/server.ts` | `@kit/support-chat/server` | `supportChatResponse(request, options)`: the API route (`Request` -> `Response \| null`) |
| `src/token.ts` | `@kit/support-chat/token` | `chatClaims`, `signChatToken` (HS256, WebCrypto), `verifyChatToken` |
| `src/loader.ts` | `@kit/support-chat/loader` | `mountSupportChat(options)`, `openSupportChat()`: framework-free browser loader |
| `src/lazy.ts` | `@kit/support-chat/lazy` | `mountSupportChatLazy`, `openSupportChat`: the chat off the critical path |
| `src/launcher.ts` | (loader) | The small launcher that never covers fixed/sticky UI (content scrolls under it); the close button while the chat is open |
| `src/sdk.ts` | (hosted) | Entry of the desk's hosted SDK `/sdk/v1/chat.js` (`window.OrcheSupport.init`, API v1); `lazy.ts` / `<SupportChat>` are the stub that loads it |
| `src/panel.ts` | (loader) | The open panel: placed above the launcher, the branded loading panel while the desk loads |
| `src/react.tsx` | `@kit/support-chat/react` | `<SupportChat />`, `openSupportChat()` |
| `src/node.ts` | `@kit/support-chat/node` | `nodeSupportChat(options)`: Express/Connect adapter |
| `contract.test.ts` | | JWT, route, cookies, sign-out reset, CORS: `bun test kit/core/support-chat/contract.test.ts` |

React comes from the app (`react` is an optional peer, never a dependency of this module): bun links the app's copy,
so the page never bundles two Reacts (a second copy = blank page, invalid hook call).

## Server: one route on the product API

```ts
const chat = (request: Request) => supportChatResponse(request, {
  url: env.LIBREDESK_URL, inboxId: env.LIBREDESK_INBOX_ID, secret: env.LIBREDESK_INBOX_SECRET,
  environment: env.APP_ENV, ownDomain: "example.com",
  user: async (r) => { const u = await sessionUser(r.headers); return u && { id: u.id, email: u.email, name: u.name }; },
  attributes: async (r) => ({ plan: (await sessionUser(r.headers))?.plan, release: env.APP_RELEASE }),
  onError: (error, { code }) => captureException(error, { tags: { where: "support_chat", code } }),
});
// Hono:   app.get(SUPPORT_CHAT_PATH, async (c) => (await chat(c.req.raw)) ?? c.notFound());
// Worker / Bun.serve: const r = await chat(request); if (r) return r;
// Express: app.use(nodeSupportChat({ ...options, trustProto: true }));
```

`GET /api/support/chat` answers `{ config: { baseURL, inboxID, userJWT, cookieDomain } }`, or `{ config: null }` when
chat is off (outside `production`, `LIBREDESK_URL` unset or `none`, no inbox id):

- Signed-in user: `userJWT` = HS256 over `external_user_id` (the product user id), `email`, `first_name`,
  `last_name`, `exp` (1 h), `contact_custom_attributes` (`first_touch_channel/_medium/_campaign/_content` from the
  attribution cookies, `platform: web`, plus the product's `attributes()`: plan, release; scalars only, no personal
  data). Anonymous visitor: `userJWT: null`. No secret: everyone chats anonymously and `onError` is told once.
- Keeps an anonymous conversation: the desk's `libredesk-session-<inbox>` and `libredesk-visitor-<inbox>` cookies
  are re-issued by the product's server (`Set-Cookie`, 400 days, `Domain=.<ownDomain>`). Cookies written by page
  scripts are capped at 7 days in Safari; server cookies are not. The same cookies on `.<ownDomain>` make www, app
  and api one chat. The desk keeps visitor sessions 180 days sliding (its Redis must be persistent).
- Sign-in merges: the widget sends the visitor token with the new identity and the desk moves the visitor's
  conversations to the identified contact.
- Sign-out: the route marks a browser whose desk session belongs to a signed-in user (HttpOnly
  `kit-chat-identified-<inbox>`); the first call without a user drops that session (`reset: true`), so the next
  person on the device never sees it. An anonymous visitor's session is never dropped.
- CORS with credentials for the own domain's origins only.

Mount the route BEFORE the product's own CORS or origin allow-list (middleware or a `fetch` check that refuses other
origins before routing). The route answers CORS itself for every origin on `ownDomain` (`https://example.com`,
`https://www.example.com`, `https://app.example.com`), with credentials and its own `OPTIONS` answer; a guard in front
that allows only the apex refuses the chat on www. Hono: register `app.get(SUPPORT_CHAT_PATH, ...)` (and
`app.options(SUPPORT_CHAT_PATH, ...)` when a preflight can reach it) above the guard's `app.use("*", ...)`. Worker /
Bun.serve: call `chat(request)` first in `fetch` and run the guard only when it returned null. Check: a request to the
route with `Origin: https://www.<domain>` answers 200 with `access-control-allow-origin: https://www.<domain>`.

Behind a TLS tunnel or reverse proxy that reaches the API over plain http (a Bun/Node server under launchd or systemd
behind a tunnel), `supportChatResponse` takes the scheme from `request.url`, so the re-issued desk cookies lose
`Secure`. It reads no forwarded header itself. Fix the scheme at the trusted proxy boundary, in the product's server:
only when the listener is reachable by the proxy alone (bound to loopback or a unix socket, the tunnel's own
connector in front) and the proxy sets `x-forwarded-proto` itself (overwrites, never appends a client's value):

```ts
// The listener is on 127.0.0.1 and only the tunnel connects to it: its x-forwarded-proto is the proxy's word.
const atProxy = (r: Request) =>
  r.url.startsWith("http:") && r.headers.get("x-forwarded-proto") === "https" ? new Request(`https:${r.url.slice(5)}`, r) : r;
const r = await chat(atProxy(request)); if (r) return r;
```

A listener the internet can reach directly never trusts the header (anyone can send it). `nodeSupportChat`'s
`trustProto: true` (Express sample above) is the same rule: set it only behind such a proxy. Check: through the public
host, a chat config call with a desk session cookie answers `Set-Cookie: libredesk-session-<inbox>=...; Secure`.

## Browser: one line

```tsx
<SupportChat endpoint={`${apiUrl}${SUPPORT_CHAT_PATH}`} userId={user?.id ?? null} consent={isTrackingAllowed} />
// Server-render it (root layout, not behind `typeof window`) so the HTML carries the early button; a nonce-only
// script-src passes this response's nonce: <SupportChat nonce={nonce} … />
// Put it at the TOP of <body> (before the page's content): the early script inside it runs where it sits, so at the
// end of a big body it paints only once the whole HTML arrived (+1.2 s on 4G).
<button type="button" onClick={() => openSupportChat()}>Chat with us</button>     // or data-support-chat
```

Static site without React: `mountSupportChatLazy({ endpoint })` from `@kit/support-chat/lazy` (or `{ baseURL,
inboxID }` without an API: anonymous only). Options: `launcher` (`corner` `bottom-right|bottom-left`, `offset {x,y}`,
`color` = fallback brand colour, `colorVars` = the site's CSS variables holding its brand colour, `label`, `hideOn`
paths or regexps; `false` = no launcher, the product's own Help button opens the chat), `language`, `consent`.
Set `editPreChatEmail: true` to let a guest review and correct the address before sending a first message when the
desk asks for email. The composer keeps its draft. This does not change email addresses on existing conversations.

For a multilingual site using one inbox, set `language` per page (e.g. `vi-VN` on `/vi`) and provide
`preChatEmailByLanguage` on the chat mount. Keys match the configured language exactly (mount option first,
then the API's language). Without a matching key or a non-blank field, the desk uses its existing inbox copy.
Only the guest email step changes; the inbox greeting, UI language rules, and whether email is required are unchanged.
For a React site that switches languages without a page reload, key `<SupportChat>` by language to remount it.

```ts
const preChatEmailByLanguage = {
  "en-US": { label: "Your email", placeholder: "you@example.com",
    note: "So we can reply if you leave. [Privacy](https://example.com/privacy)" },
  "vi-VN": { label: "Email của bạn", placeholder: "ban@example.com",
    note: "Để chúng tôi trả lời khi bạn rời đi. [Quyền riêng tư](https://example.com/vi/privacy)" },
};
mountSupportChatLazy({ endpoint, language: "vi-VN", preChatEmailByLanguage });
```

- Zero impact on the site (owner rule): nothing of the chat is on the page's critical path. `<SupportChat>` and
  `mountSupportChatLazy` fetch the loader as its own chunk (dynamic `import()`) only after the page's `load` event and
  an idle moment, and never suspend or delay the page; the loader then reads the config route (no request before
  `load`), creates the launcher and places it in idle slices only (one probe row per slice, after the page has been
  quiet for 300 ms: no mutations, resizes, scrolling or finite CSS animations; a page that never settles shows the button in its corner after 3 s without probing, the probes wait for a quiet moment),
  so the page's own animations start and run exactly as without chat. Mutations only reset a timer (style-only
  changes from JS animations cost nothing). The desk's script is prefetched on idle and runs (creating the desk's
  frame) only when the visitor reaches for the chat: hover/focus/mouse-down on the launcher or the first open. A
  visitor who already chatted (desk session cookie, `consent()` true) gets the desk on idle so replies show as a
  badge. A click opens at once: a branded loading panel (brand-colour header with the product's logo and name, shimmering
  bubbles, localized "Connecting…", light/dark) stands in, sized like the chat; the desk's frame stays invisible on
  the panel surface colour until it says it loaded (`WIDGET_LOADED`), then cross-fades in 150 ms. Not ready in 8 s
  (`slowMs`): retry + "Email us" (`email` option or the page's first mailto: link). `name` / `logo` override the
  page's og:site_name / icon. The launcher is
  `contain`ed, fixed (no layout shift) and follows prefers-reduced-motion. `perf-budget.ts` (below) guards this.
- Brand colour: the launcher (button, X, edge tab, focus ring, skeleton) takes the site's brand colour from its CSS
  variables at runtime (`--brand`, `--color-brand`, `--primary`, ... or `colorVars`; a specific brand variable wins over the generic `--primary`; shadcn channel lists like
  `222 47% 11%` work), so dark mode and theme switches follow (prefers-color-scheme, a class/`data-theme` on
  <html>/<body>); else `color`. The icon is white or black, whichever contrasts more.
- Open/close: while open the launcher stays in place and is the close button (X, `aria-expanded="true"`, label
  `closeLabel`, default "Close chat"); a click or Escape closes;   The desk's panel sits right above it on the launcher's side (a collapsed tab shows the full close button while
  open and goes back to the tab after). Phones (the panel fills the screen): the launcher hides and the panel's own
  header close button closes, so nothing covers the send and attach buttons.
  `launcher: false` shows only this close button while the chat is open. `toggle()` opens or closes.
- Every open fires `kit-support-chat:opened` on `window` (`CHAT_OPENED_EVENT`, detail `{ returning }`); the kit's
  browser telemetry (`initKit`) sends it as `support_chat_opened`, so opens are counted without product wiring.
- `#support-chat` in the URL or any `[data-support-chat]` element opens the chat. `refresh()` after an in-page
  sign-in or sign-out (`<SupportChat userId>` does it when the id changes).
- The launcher: a full round button (48 px, 44 px on phones) at the product's corner everywhere (desktop, phone,
  website, web app); it is never collapsed by itself (no tab on scroll, on phones or over content, owner 2026-12-11).
  Ordinary page content (text, links, cards, media) scrolls under it and never moves it or switches its corner. Only
  fixed or sticky UI in its corner (cookie banner, bottom nav, CTA, toast, other widgets) moves it: above the bar
  first (up to 40 % of the viewport), the other bottom corner only when that fails (probe: `elementsFromPoint`). A
  visitor's drag position wins. A small "x" badge on its top-left corner (shown on hover/focus with a mouse, always
  on touch screens; >= 24 px tap target; label
  `hideLabel`, default "Hide chat button") collapses it to a slim edge tab at the right edge; a tap on the tab
  (label `showLabel`, default "Show chat button") brings the button back without opening the chat. The choice is
  kept per site in localStorage (`kit-support-chat:collapsed`). Hidden while the on-screen keyboard is open and on
  `hideOn` routes (while the chat is open it shows as the close button there too).

## First paint and loading

- The stub (`lazy.ts` / `<SupportChat>`) paints the launcher at once (`early.ts`): inline SVG, CSSOM styles (CSP-safe),
  colour and spot from `kit-support-chat:early` in localStorage (written by the SDK on every placement/recolour), else
  the brand variable of the page. Server-rendered pages get the same function as a tiny inline script inside the
  component's element, so the button shows before hydration. A click before the SDK is there opens the chat as soon
  as it mounts; hovering/touching the button loads the SDK at once. Chat off (config route) = nothing painted next
  time. The SDK replaces the early button in the same frame, same spot (no flicker, no jump).
- Static sites whose CSP allows no inline script (`script-src 'self'`, no server render, no nonce): the inline
  script cannot run and the button would wait for the app bundle (seconds on 4G). Serve the early script as a
  same-origin file instead and load it render-blocking in <head>, after the stylesheets (it paints the moment
  <body> exists, i.e. with the first frame, and reads the brand variables):
  - Vite: `plugins: [supportChatEarly({ label, hide, enabled })]` from `@kit/support-chat/vite` (emits
    `/support-chat-early.js`, adds the tag to index.html on `vite build`; `enabled: false` for builds without chat).
  - Own static build: write `earlyFile()` to `<out>/support-chat-early.js` and put `earlyTag(options)` in each
    chat page's <head> (`@kit/support-chat/vite` re-uses both from `early.ts`).
  - Mount as usual with `<SupportChat early="external" … />` (no inline script; it adopts the painted button) or
    `mountSupportChatLazy`. Only add the tag on pages and builds that mount the chat.
- Colour: the brand colour must stand out from the page behind the launcher (>= 3:1); else the site's accent /
  `--primary-foreground`, else a light (dark) ring.
- Loading panel: "Connecting…" -> "Loading your conversation…" (a stored desk session) or "Starting a new chat…"
  (localized), the visitor's last messages (cached per inbox from the desk frame's `KIT_RECENT`, cleared on sign-out)
  greyed until live, and a composer that works at once: what is sent there is queued and handed to the chat
  (`KIT_COMPOSE`) once live (a new visitor gives the email first: the text waits in the chat's box).

## Continue the chat from a reply email

Reply emails link to `<site>/?lc_resume=<token>#support-chat` (`CHAT_RESUME_PARAM`). The loader removes the token from
the address bar at mount, trades it at the desk (`CHAT_RESUME_PATH`) for that conversation's chat session, writes the
desk cookies before the desk's script runs and opens the chat. Signed-in users keep their own session (the link never
signs anyone in); an expired link just opens the chat.

## Tests

- `bun test kit/core/support-chat/contract.test.ts` (in the web pack's gates).
- Against a real desk (kit repo only): `test/support-chat-e2e/` (`site.ts` = a test product on www/app/api hosts;
  `run.ts` = widget, anonymous message, real-time reply, reload, new tab, browser restart, www -> app, sign-in merge
  by reload and in-page, second browser, sign-out; `open-close.ts` = launcher at once, X while open, panel above it, click/Escape/phone
  header close, edge tab, skeleton on a slow network (desk URL + inbox, page served on a trusted origin; `WIDGET_JS`
  tests a desk widget build before installing it); `launcher.ts` = no overlap on desktop and phone with banners,
  bottom nav, text to the corner, scrolling, keyboard, listed routes, remount; `overlap.ts` = the independent
  overlap check used on every product's live pages; `media.ts` = photo compression without EXIF/GPS, voice message,
  video with progress, too-large refusal, retry, cancel (needs the desk build with the widget media patch);
  `branding.ts <url>...` = no vendor name or logo in the chat DOM, titles or network URLs; `perf-budget.ts` = no desk
  needed: a busy page with a JS animation at 4x CPU, chat on vs off: no config read before `load`, no task of ours
  > 50 ms, none of our work while the page animates, the animation starts and runs as without chat; `early.ts` =
  launcher at first paint with the SDK late, SDK takeover without a gap or jump, loading steps, composer queue,
  cached conversation <= 200 ms after the tap, contrast on a dark page). Test chats use the desk's hidden QA inbox
  (`INBOX_ID` = registry `qa`), never a product inbox; a test that must use one deletes its contact in `finally`.

## Desk build

The chat frame comes from the desk. The fleet runs a patched desk build (voice messages, photo compression,
upload progress/retry/cancel, camera, paste and drop, microphone permission for the frame, no vendor name in the
frame). Its source is published as the network service's corresponding source (AGPL-3.0 section 13); the product's
licenses page links to it. A page that sends `Permissions-Policy: microphone=()` blocks voice messages.

## Hosted SDK (decoupled from product releases)

- Products bundle only the stub: `<SupportChat>` and `mountSupportChatLazy` wait for load + idle, read the config
  route (or use `baseURL`), load `${desk}/sdk/v1/chat.js` and call `window.OrcheSupport.init(options)` (the config
  already read is passed as `preread`). If the SDK does not load in 15 s the page has no chat; nothing throws.
- The desk install builds `src/sdk.ts` (IIFE, minified) from the Kit commit it installs and serves it from
  `/sdk/v1/chat.js` (short edge/browser TTL + ETag); `libredesk-sdk rollback <release>` switches back.
- Launcher, panel, loading, drag and colour changes ship with a desk install; a breaking API change is `/sdk/v2/`
  plus a new stub (fleet sync + product releases).
- Touch screens: no x badge; drag the button (chat-head style): onto the trash at the bottom centre = collapse to the
  edge tab, elsewhere = snap to the nearer side at that height (kept per site in `kit-support-chat:spot`).

## Security headers

Every product allows the chat in its CSP and Permissions-Policy: build them with `withSupportChat()` / `supportChatPermissions()` (`./csp`). The full-gate step `support-chat:csp` (`src/csp-check.ts`) fails a policy that misses the desk; see docs/standards/support.md.

The step needs the desk URL (`supportDesk` in kit.config.ts, `KIT_SUPPORT_DESK_URL`, or a `Support desk:` line in
AGENTS.md). Without one it prints `desk URL unknown ... nothing checked` and exits 0, and a passing gate shows only
the step's one line: a green `support-chat:csp` then means the headers were NOT checked. A product that mounts the
chat sets `supportDesk` in kit.config.ts. Verify by running the step yourself:
`bun kit/core/support-chat/src/csp-check.ts` must print `N header source(s) allow the support chat (<desk origin>)`
with N > 0 (0 = it found no header source: nothing checked either) or list the gaps; `--desk <desk URL>` checks once without the config. A policy rendered by a build script
needs `supportDeskRender` too, else only the source files are read. The gate's default steps stay as they are.
