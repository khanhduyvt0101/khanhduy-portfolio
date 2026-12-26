# feedback

Two things, two owners, two exports. A product uses exactly these:

| Export | What | Goes to |
|---|---|---|
| `report` | A bug, idea, question or praise, with up to 3 screenshots, handled by someone, with a status and a "fixed" notice | The self-hosted feedback service `services/feedback` (wire contract: its `docs/API.md`) |
| `signal` | Thumbs, a short free text, cancel or paywall reasons, corrections | One watch `$feedback` event (behaviour data; the product stores nothing) |

Never send a report as a watch event or a signal to the service. Only `production` sends (`environments.md`).

## Files
| Path | Import | What |
|---|---|---|
| `src/report/contract.ts` | `@kit/feedback/report` | Kinds, platforms, caps, `Report`, `ReportResult`, `REPORT_PATH` (`/api/feedback`). No dependencies |
| `src/report/server.ts` | `@kit/feedback/report/server` | `createFeedbackClient()`: `submitReport`, `listMine`, `getStatus` with the app's server key (`user` identity); runtime-neutral `fetch` |
| `src/report/route.ts` | `@kit/feedback/report/route` | `reportRoute(options)` (Hono) / `handleReport(request, options)`, `perUserLimit()` |
| `src/report/client.ts` | `@kit/feedback/report/client` | Browser, no UI: `sendReport`, `fetchMyReports`, `collectContext`, `prepareImage` |
| `src/report/widget.tsx` | `@kit/feedback/report/widget` | `<ReportWidget />`: React, unstyled, shadcn-friendly |
| `src/report/support-precheck.ts` | (CLI) | Zero-token precheck of the `support` autopilot job: closes our test reports and sales mail (`src/report/triage.ts`), then exit 0 when a real user's report waits, 1 when none, 2 when it cannot tell |
| `src/report/discord.ts` | `@kit/feedback/report/discord` | `/feedback` modal JSON, `modalKind`, `submitDiscordReport`, `replyFor` |
| `src/signal/*` | `@kit/feedback/signal`, `/signal/route`, `/signal/client`, `/signal/widget` | `parseSignal`, `signalRoute`, `submitSignal`, `<SignalWidget />` (thumbs + short text, `/api/signal`) |
| `../feedback-native/` | | Not in this module: report clients for iOS and Android (FeedbackKit) and macOS (`KitReports`), installed only with the ios, android or mac pack (`kit/core/feedback-native/README.md`) |
| `contract.test.ts` | | Both wires end to end against fakes: `bun test kit/core/feedback/contract.test.ts` |

React comes from the app (`react` is an optional peer, never a dependency of this module): bun links the app's copy,
so the page never bundles two Reacts (a second copy = blank page, invalid hook call).

## Report: server side (web API, bot, any backend)
```ts
app.on(["GET", "POST"], REPORT_PATH, reportRoute({
  service: () => createFeedbackClient({ url: env.FEEDBACK_URL, appId: env.FEEDBACK_APP_ID,
    serverKey: env.FEEDBACK_SERVER_KEY, environment: env.APP_ENV, platform: "web", appVersion: env.APP_RELEASE }),
  user: async (request) => { const u = await sessionUser(request.headers); return u && { id: u.id, email: u.email }; },
  allow: perUserLimit({ max: 5, windowMs: 60_000 }),
  onError: (error, { code }) => captureException(error, { tags: { where: "feedback_report", code } }),
}));
```

- `FEEDBACK_URL` and `FEEDBACK_APP_ID` are public; `FEEDBACK_SERVER_KEY` is a production-only secret that never
  reaches a browser or an app build. `mode`: `send` (production with all three), `capture` (every other environment,
  and a test runner pointed at a non-loopback URL: kept in `captured`, logged, answered `{ ok: true, captured: true }`),
  `not_configured` (production missing a value: the route answers `503` and calls `onError`), `off` (production with
  `FEEDBACK_URL=none`, a company without the service: `503`, `onError` is not called; do not mount the widget).
- `user(request)`: the signed-in user; `null` = `401`. `internal: true` flags a team member's report (same instance).
  `email` is sent as the contact only when the user ticked "tell me when it is fixed". `allow(request, user)`: false
  answers `429` (per-user limit); the service enforces the daily quotas.
- `POST` takes `multipart/form-data`: `kind`, `message`, `image0..2`, `context` (JSON: `path`, `release`,
  `viewport`, `user_agent`, `locale`; anything else is dropped), `notify=1`, `id` (UUID, for retries). `GET` lists
  the user's reports (text, status, fix note; no attachment URLs). Answers: `200 { ok, id, captured }`, `400`
  (`invalid_kind`, `empty`, `too_many_images`, `invalid_body`), `401`, `413`, `429`, `502` (service error or
  unreachable), `503` (`not_configured`).
- Outside a web route, call `submitReport({ userId, kind, message, images })`, `listMine(userId)` and
  `getStatus(userId, id)` directly. `userId` is opaque: 1-200 printable ASCII characters without spaces.

## Report: web widget
```tsx
<ReportWidget endpoint={`${apiUrl}${REPORT_PATH}`} release={release} components={{ Button, Textarea }} />
```

Kind picker, message, up to 3 screenshots (file picker or paste; re-encoded as JPEG without metadata, at most 2000
px), "tell me when it is fixed", automatic context (path, release, viewport, user agent, locale), a sent state and a
"My reports" list (`showMine={false}` hides it). Props: `labels`, `className`, `components`, `credentials`, `fetch`,
`onSubmitted`. Styling hooks: `data-slot` `report` and `report-*`. A retry after an error resends the same id.
Use `showTitle={false}` inside a titled dialog, `showNotify={false}` when no notifications are sent, and
`allowImages={false}` for a text-only form (including paste). Changing the last two settings resets the draft.
These are UI controls, not guest authentication or upload authorization; enforce those at the product API.

## Report: Discord, desktop, mobile
`feedbackModal(kind)` is the plain modal JSON a bot library accepts; `modalKind(customId)` recognises its
submission; `submitDiscordReport(client, { userId, kind, message, guildId })` sends it with a client created with
`platform: "discord"` (the Discord user id is the user). The discord pack wires it as `/feedback`.

Backends migrating clients with larger attachments can pass `files` (including `[]` for text-only reports) to
`submitReport` after the shared service supports the server-only route. Files are opaque authenticated downloads,
up to five at 10 MiB each, and cannot be combined with `images`. Reuse the report ID and source `clientCreatedAt`
on retries. Send only files the user chose to share.

Apps use the `install` identity (own secret, no server key): modules `feedback-native/ios`, `feedback-native/android` (FeedbackKit)
and `feedback-native/macos` (`KitReports`), required and wired by the ios, android and mac packs only.

## Signal
```ts
app.post(SIGNAL_PATH, signalRoute({ distinctId: async (request) => (await sessionUser(request.headers))?.id }));
<SignalWidget endpoint={`${apiUrl}${SIGNAL_PATH}`} surface="pricing" components={{ Button, Textarea }} />
```

`thumbs` needs `rating` (1 or -1), `free_text` needs `text` (trimmed, <= 500 characters); `surface` is a slug,
`website` a honeypot, unknown fields are dropped. The route sends one `$feedback` event (`kind`, `rating`, `text`,
`surface`, `path`, `source: "web_widget"`) via the invocation's watch client and answers `{ ok: true, id }` (`id` null
when telemetry is off or the honeypot was filled). Other signals (`cancel_reason`, `paywall_reason`, `scan_correction`)
use `feedback()` of the watch wrapper. The web pack mounts only the report route.
