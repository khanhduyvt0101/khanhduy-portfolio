# @kit/watch (TypeScript SDK)

One package for watch (self-hosted errors + product analytics): errors, product analytics and web replay for the
browser, Cloudflare Workers, Bun/Node, React and Electron, plus a Vite/Rollup plugin and the `watch` CLI.
Everything goes to `POST {host}/v1/batch` (protocol v1, see the repo root `README.md`).

ESM only. `web-vitals` (Apache-2.0) is a lazy runtime dependency; `@rrweb/record` is an optional dependency, loaded lazily only when replay is on.

| Entry | Use |
|---|---|
| `@kit/watch/browser` | errors + breadcrumbs + analytics + replay |
| `@kit/watch/react` | `<ErrorBoundary>`, `captureRouterError`, `useRouteErrorCapture` |
| `@kit/watch/node` | Bun and Node servers, scripts, bots |
| `@kit/watch/worker` | Cloudflare Workers `withWatch` |
| `@kit/watch/electron/main` · `/preload` · `/renderer` | Electron |
| `@kit/watch/vite` | debug-id injection + source map upload |
| `watch` (bin) | uploads (source maps, dSYM, ProGuard, Breakpad) + agent commands |

## Runtimes (each one proven in the real runtime against a local watch server, checked via `/v1/sql`)

| Runtime | Entry / setup | Proof |
|---|---|---|
| Browser (Chromium, Firefox, WebKit) | `/browser` + `/vite` | `e2e/run.ts` (Playwright) |
| Node (22+, type stripping) | `/node` | `e2e/runtimes/mcp.ts`, unit child-process tests |
| Bun (`Bun.serve`, scripts, Express 5, Hono) | `/node`: `serve`, `wrapHandler`, `expressRequestHandler`/`expressErrorHandler`, `honoMiddleware` | `e2e/runtimes/frameworks.ts` |
| `bun build --compile` binaries | `/node` + `watch sourcemaps upload` of `app.map` (works with `--sourcemap=none`) | `e2e/runtimes/bun-compile.ts` |
| Cloudflare Workers (fetch, scheduled, waitUntil) | `/worker` `withWatch` + `watch sourcemaps inject/upload` of the wrangler bundle | `e2e/runtimes/workers.ts` (workerd via `wrangler dev`) |
| Durable Objects (fetch, alarm, webSocketMessage, RPC) | `/worker` `instrumentDurableObject` | `e2e/runtimes/workers.ts` |
| Cloudflare Pages Functions | `/worker` `pagesMiddleware` in `functions/_middleware.ts` | `e2e/runtimes/workers.ts` (`wrangler pages dev`) |
| TanStack Start (server fns, loaders, SSR render) | `/tanstack-start` `watchMiddleware` + `watchStreamHandler`, `/vite` in every environment | `e2e/runtimes/tanstack-start.ts` |
| Next.js `output: "export"` (Turbopack + webpack) | `/browser`; `watch sourcemaps inject out/ && watch sourcemaps upload out/ --delete` | `e2e/runtimes/nextjs.ts` |
| Astro (static) | `/browser` + `/vite` plugin in `vite.plugins` | `e2e/runtimes/astro.ts` |
| Vite (any app) | `/vite` `watchSourcemaps` | `e2e/run.ts`, tanstack-start, astro |
| MCP stdio servers | `/node` with `flushOnStdinClose: true`; nothing is written to stdout | `e2e/runtimes/mcp.ts` (`@modelcontextprotocol/sdk` client + server) |
| Electron (main, preload, renderer, minidumps) | `/electron/*` | [`e2e/electron/run.ts`](e2e/electron/run.ts) (lands with the `feat/electron` branch) |

## Install

In a product the SDK is the kit module `kit/core/watch/js` (workspace package `@kit/watch`); products import the
kit wrappers (`@kit/watch/kit/*`), not this package directly. Build `dist/` with `bun run build` in that directory.

Keys: the project **public key** (`wk_…`, write-only, safe in apps) for ingest; a **ci** token for uploads; a
**read**/**write** token for the CLI agent commands. Host: `https://watch-in.example.com` for apps.

## Browser

```ts
import * as watch from "@kit/watch/browser"

watch.init({
  key: import.meta.env.VITE_WATCH_KEY, host: "https://watch-in.example.com",
  release: import.meta.env.VITE_RELEASE, dist: "web", environment: "production",
  // errors
  sampleRate: 1, ignoreErrors: [/ChunkLoadError/], denyUrls: [/googletagmanager/], allowUrls: ["/assets/"],
  beforeSend: (event, hint) => event,            // return null to drop; may be async
  beforeBreadcrumb: (crumb) => crumb,
  // analytics
  persistence: "localStorage+cookie",            // | "localStorage" | "cookie" | "sessionStorage" | "memory"
  capturePageview: "history_change", capturePageleave: true, autocapture: true, rageclick: true,
  bootstrap: { distinctID: serverId, isIdentifiedID: true },
  beforeCapture: (item) => item,                 // before_send for analytics items
  replay: { sampleRate: 0.5 },                   // lazy chunk + @rrweb/record, sensitive inputs masked
  optOutByDefault: false, respectDnt: false, errorsIgnoreConsent: false,
})

watch.capture("checkout_started", { plan: "pro" }, { send_instantly: true })
watch.identify(user.id, { email: user.email }, { first_seen: date })   // merges only anonymous → identified
watch.setPersonProperties({ plan: "pro" })
watch.alias("other-id"); watch.group("church", churchId, { name })
watch.register({ app: "web" }); watch.register_once({ source }); watch.unregister("app")
watch.reset()          // new anonymous id + session; device id and consent are kept (reset(true) also new device)
watch.optOut(); watch.optIn(); watch.hasOptedOut()
watch.get_distinct_id(); watch.getSessionId()
watch.captureException(err, { tags, extra, level, fingerprint, contexts, user, attachments })
watch.captureMessage("text", "warning")
watch.feedback({ kind: "paywall_reason", reason: "too_expensive", trigger: "scan_limit" })  // $feedback, see below
watch.withScope((s) => { s.setTag("k", "v"); watch.captureException(err) })
watch.setUser({ id, email }); watch.setTag("k", "v"); watch.setContext("c", {}); watch.addBreadcrumb({ category, message, data })
await watch.flush()
```

What it does on its own: `window.onerror` / `onunhandledrejection` (chained), breadcrumbs for console, fetch, XHR
(never our ingest URL), history and `ui.click` / `ui.input` (no values), `$pageview` (initial + SPA history changes,
with `$prev_pageview_*`), `$pageleave` on `pagehide`, `$autocapture` clicks/submits with a standard
`$elements_chain` (no input values; `data-watch-ignore` / `ph-no-capture` opt out), `$rageclick`. Session id rotates
after 30 min idle or 24 h; `window_id` per tab. Transport: 3 s batches, errors immediately, gzip via
`CompressionStream`, `fetch` keepalive under the shared 64 KB budget, `sendBeacon` (plain JSON, split under 64 KB) on
pagehide/hidden, 413 halves the batch, 429 pauses (Retry-After, default 60 s), retries with backoff, dedupe of
consecutive identical errors and a 50/10-per-10 s token bucket. A second, errors-only instance:
`new BrowserWatch().init({ ..., captureErrors: true, autocapture: false, capturePageview: false })`.

Feedback (headless, [docs/FEEDBACK.md](../docs/FEEDBACK.md)): `feedback({ kind, rating?, reason?, text?, ...context })`
captures a `$feedback` event. `kind` must be `scan_correction | cancel_reason | paywall_reason | thumbs | free_text`
(else nothing is sent and it returns `undefined`); `reason`/`text` are trimmed, `text` capped at 500 characters,
undefined/null values dropped, extra context ids (`scan_id`, `predicted_id`, `chosen_id`, `model`, `placement`,
`trigger`, `interval`, `issue_id`, …) kept. Session/window ids are attached like every capture. Also on `/node`
(`feedback({ distinctId, kind, ... })`) and Workers (`ctx.watch.feedback(f, distinctId?)`); types `Feedback`,
`FeedbackKind` and `feedbackProps()` are exported.

Replay chunks are cut every 5 s / 512 KB (and right after a full snapshot), sent in their own batches as
`{type:"replay", session_id, window_id, replay:{seq, events}}`. Replay is internal, so page text, images and ordinary
input values are recorded. Always masked: password inputs, one-time codes (`autocomplete="one-time-code"`, otp/2fa
names), card fields (`autocomplete="cc-*"`, cvc/cvv names) and inputs inside `data-watch-mask` / `.ph-mask`
(`maskInputSelector` adds a selector; `maskAllInputs: true` masks every input value). Text masking:
`data-watch-mask` / `.ph-mask`; blocking: `data-watch-block` / `.ph-no-capture`. Don't mask whole pages
(`maskTextSelector: "*"`) or block the app root.

## Web Vitals (browser)

Enabled by default: `webVitals: true` is equivalent to `webVitals: { sampleRate: 1 }`.
Set `webVitals: false` to disable, or `webVitals: { sampleRate: 0.1 }` to sample 10% of pageviews.
The attribution build of `web-vitals` 6.2.3 loads from a dynamic `./vitals.js` import on idle after init
(`requestIdleCallback`, timeout 2 s; a short timer otherwise). With code splitting, no web-vitals code is in the
core entry chunk. Without splitting, bundlers may inline all dynamic imports (including replay).

One `$web_vitals` event per measured pageview is sent on the first hidden/pagehide or SPA route change, with
all metrics collected so far: `$web_vitals_{LCP,INP,CLS,FCP,TTFB}_value` and corresponding `_event` objects
(`name`, `value`, `delta`, `id`, `rating`, `navigationType`, compact `attribution`). Times are milliseconds;
CLS is unitless. Attribution keeps element selectors, scrubbed LCP URLs and timing phases, not DOM nodes,
performance entry objects or text. Unsupported metrics are omitted, never invented. A page with FCP and no
layout shift reports CLS 0. SPA navigations flush the previous page; later SPA pageviews only receive metrics
reported again by the browser/library (CLS is the increase since navigation). LCP/FCP/TTFB remain document-load
metrics, not fabricated soft-navigation timings. INP needs a qualifying interaction and may be absent.

## Heatmaps and scroll depth (browser)

Enabled by default: `heatmaps: true` is equivalent to
`heatmaps: { flushIntervalMs: 5000, rageClicks: true, deadClicks: true }`. Set `heatmaps: false` to disable.
The small `./heatmaps.js` module is dynamically imported on idle after init, independently of replay.
It captures click coordinates in viewport CSS pixels, scroll offset, fixed/sticky ancestry and a short CSS
selector (id / test data attributes / classes; never text or input values). Three nearby clicks in one second
add a `rageclick`; no DOM mutation, navigation, scroll or selection within 2.5 seconds adds a `deadclick`.
`data-watch-ignore`, `.watch-no-capture` and `.ph-no-capture` opt elements out. Form fields are not dead clicks.

Points buffer as `$$heatmap` events with `$heatmap_data: { [url]: [{ x, y, scroll_y, target_fixed, type, selector }] }`,
flushed every 5 s (minimum custom interval 1 s), at 500 points, and on hidden/pagehide through the existing
beacon/unload transport. `rageClicks` affects heatmap points only; `rageclick` still controls `$rageclick`
autocapture. Both modules respect SDK consent and `beforeCapture`.

Scroll depth is **always on with pageviews**, even if heatmaps are disabled. The next `$pageview` and `$pageleave`
carry `$prev_pageview_pathname`, `$prev_pageview_max_scroll`, `$prev_pageview_max_scroll_percentage`,
`$prev_pageview_last_content`, `$prev_pageview_last_content_percentage` (plus last-scroll/max-content counterparts).
Percentages are fractions from 0 to 1; 1 means the bottom was reached or the page did not scroll.
See [docs/HEATMAPS.md](../docs/HEATMAPS.md) for the wire format, rollup buckets, APIs and privacy notes.

## React

```tsx
import { ErrorBoundary, captureRouterError, useRouteErrorCapture } from "@kit/watch/react"
<ErrorBoundary fallback={({ error, resetError }) => <Oops onRetry={resetError} />} beforeCapture={(s) => s.setTag("area", "editor")}>…</ErrorBoundary>
<HydratedRouter onError={(error, info) => captureRouterError(error, info)} />   // 4xx route responses skipped
function RouteError() { const e = useRouteError(); useRouteErrorCapture(e); … }
```

## Bun / Node

```ts
import * as watch from "@kit/watch/node"
watch.init({ key: process.env.WATCH_KEY!, host: process.env.WATCH_HOST!, release, environment,
  contextLines: 7, unhandledRejection: "strict" /* or "warn" */, beforeSend })

// per-request isolation (AsyncLocalStorage)
export default watch.serve({ fetch: app.fetch, routes })          // Bun.serve with a scope per request
const handler = watch.wrapHandler(async (req) => …)                 // any fetch-style handler (oRPC, …)
app.use(watch.honoMiddleware())                                    // Hono: scope per request, captures c.error (onError response unchanged)
app.use(watch.expressRequestHandler()) /* routes */ ; app.use(watch.expressErrorHandler())   // Express: 5xx captured, then next(err)
watch.withIsolationScope(async (scope) => { scope.setTag("doc", id); … })
watch.withScope((s) => { s.setContext("stream", {…}); s.setFingerprint([...]); watch.captureException(e) })
watch.setTag / setTags / setContext / setExtra / setUser / addBreadcrumb
watch.addAttachment({ filename: "input.pdf", data: buffer, contentType: "application/pdf" })   // binary ok
watch.captureException(err, { extra }) ; watch.captureMessage("x", { level: "warning", extra })
// server analytics (explicit distinct id)
watch.capture("user-1", "joined", { a: 1 }, { groups: { guild: id } })       // or capture({ distinctId, event, properties, groups })
watch.captureException(err, "user-1", { props })                              // (err, distinctId, props) signature also works
watch.identify("user-1", { email }); watch.alias("user-1", "discord-123"); watch.groupIdentify("guild", id, { name })
watch.identify({ distinctId: "user-1", anonDistinctId: deviceId, properties: { $set, $set_once } })  // joins an anonymous id ($identify: never merges two identified people; alias does)
await watch.captureImmediate(...); await watch.flush(); await watch.shutdown(2000)
watch.getClient()?.getOptions().enabled
```

Uncaught exceptions are captured as `fatal`, flushed (2 s), then the process exits 1 (unless the app has its own
listener). Unhandled rejections: `"strict"` (default) does the same when no other listener exists; `"warn"` captures
and keeps running. Server batches: 20 items / 10 s, errors immediately, 3 retries.
Queued items are flushed on SIGTERM/SIGINT/SIGHUP (the signal is re-raised when the app has no handler of its own)
and, with `flushOnStdinClose: true`, when stdin ends: use that for stdio MCP servers, whose client closes stdin
before killing them. `watch.flushAndExit(code)` replaces `process.exit` in CLIs. Compiled binaries
(`bun build --compile`) report `runtime.compiled: true` and their frames count as app code.

## Cloudflare Workers

```ts
import { withWatch, captureException } from "@kit/watch/worker"
export default withWatch((env) => ({ key: env.WATCH_KEY, host: env.WATCH_HOST, release: env.RELEASE }), {
  async fetch(req, env, ctx) {
    ctx.watch.identify(userId); ctx.watch.capture("api_hit", { path })      // per invocation
    captureException(err)    // module-level: AsyncLocalStorage with nodejs_compat, else the latest invocation
    …
  },
  scheduled, queue,          // also wrapped
})
```
Each invocation gets its own queue (no cross-request I/O); thrown errors are captured with a scrubbed request
(method, URL with secret query values filtered, allowlisted headers, never cookies/authorization) and rethrown; the
flush runs in `ctx.waitUntil`.

## Service (component id)

Every item (event, error, log, replay chunk, cron check-in) carries `service`, the stable component id from
`docs/SERVICES.md`. Set it in every init: `init({ ..., service: "api" })`. The value is normalised (lowercase,
`[^a-z0-9-]` → `-`, ≤ 63 chars). Fallback when unset: browser `web`; Bun/Node `WATCH_SERVICE` env, else `server`;
Workers `worker`; Electron `desktop` (main sets it on its items, crashReporter minidumps (`globalExtra.service`) and
renderer items; the renderer inherits main's service over the info IPC unless it passes its own `service`).

## Logs + cron monitors

Item shapes: `docs/LOGS-CRONS.md`.

```ts
watch.init({ key, host, release, environment, service: "api-health",
  logs: { console: true, levels: ["log", "info", "warn", "error", "debug"] } })   // console capture: node + worker
watch.log.warn("disk 91% full", { mount: "/srv", pct: 91 })   // trace | debug | info | warn | error | fatal

// cron / heartbeat monitor: in_progress, then ok | error (error.message) with duration in seconds; rethrows, returns fn's result
await watch.withMonitor("api-backup", () => runBackup(), "*/15 * * * *", { checkin_margin: 5, max_runtime: 30, timezone: "Asia/Ho_Chi_Minh" })
await watch.withMonitor("sync", job, { interval: 2, unit: "hour" })     // or { crontab: "0 * * * *" }

// Worker: per invocation, the final check-in is flushed before withMonitor resolves
async scheduled(c, env, ctx) { ctx.watch.log.info("tick"); await ctx.watch.withMonitor("w-job", work, c.cron) }
```
Log items carry release/environment/service and the distinct id (scope user on servers, plus session ids in the
browser, where `watch.log` exists too). They are buffered and sent every 5 s or at 50 items (`logs.flushInterval` /
`logs.flushAt`), and on `flush()` / `close()`; in Workers only at the invocation's flush. Console capture keeps the
original output, formats args like `util.format` (`%s %d %i %f %j %o %O %c`), sends them with `logger: "console"`,
never ships `[watch] …` SDK output and ignores console calls made while a log is being shipped (no recursion).

```ts
// Durable Objects: fetch, alarm, webSocketMessage/Close/Error (+ listed RPC methods) get their own scope
export const Room = instrumentDurableObject(RoomBase, (env: Env) => ({ key: env.WATCH_KEY, host: env.WATCH_HOST }), { methods: ["join"] })
// Pages Functions: functions/_middleware.ts (context.data.watch is the per-request client)
export const onRequest = pagesMiddleware((env: Env) => ({ key: env.WATCH_KEY, host: env.WATCH_HOST }))
```
Source maps: `wrangler deploy --dry-run --outdir build && watch sourcemaps inject build && watch sourcemaps upload build --release …`,
then deploy that exact bundle (`no_bundle`), or keep `upload_source_maps` and inject before upload.

## TanStack Start

```ts
// src/start.ts
const watchRequest = createMiddleware().server(watchMiddleware(captureException))
const watchFunctions = createMiddleware({ type: "function" }).server(watchMiddleware(captureException))
export const startInstance = createStart(() => ({ requestMiddleware: [watchRequest], functionMiddleware: [watchFunctions] }))
// src/server.ts
watch.init({ ... })   // @kit/watch/node
export default createServerEntry({ fetch: createStartHandler(watchStreamHandler(defaultStreamHandler, watch.captureException)) })
```
Server-fn errors only reach function middleware; SSR loader errors are stored on the match (no throw) and render
errors only reach React's stream `onError`: the three hooks above cover all of them. Client: `/browser` + `/vite`.

## Electron

```ts
// main (before app "ready": crashReporter must start early)
import * as watch from "@kit/watch/electron/main"
watch.init({ key, host, release: `acme-desktop@${app.getVersion()}`, dist: `${process.platform}-${process.arch}`, environment,
  unhandledRejection: "warn" })              // Electron apps usually keep running
watch.setEnabled(userAllowsCrashReports)   // also toggles minidump upload; getClient()?.getOptions().enabled
watch.setUser({ id })                      // also adds distinct_id to minidumps

// BrowserWindow: sandbox + contextIsolation work; point the preload at the CommonJS build
new BrowserWindow({ webPreferences: { preload: require.resolve("@kit/watch/electron/preload.cjs"), contextIsolation: true, sandbox: true } })

// renderer (bundled by Vite/webpack like any web code)
import * as watch from "@kit/watch/electron/renderer"
watch.init({ replay: true, autocapture: false })   // replay: lazy @rrweb/record, sensitive inputs masked, chunks over IPC
```

**Preload.** A sandboxed preload (Electron's default since 20) can only `require("electron")` and a few built-ins: no
ESM, no relative files. So either use `@kit/watch/electron/preload.cjs` as `webPreferences.preload` directly,
or, if you have your own preload, bundle `import "@kit/watch/electron/preload"` into it (Vite/esbuild with
`format: "cjs"`, `electron` external), or load ours as an extra preload with
`session.registerPreloadScript({ type: "frame", filePath })`. Both expose `window.__watch` (contextBridge when
`contextIsolation` is on).

**Renderer → main.** The renderer has no key and no network: batches go over IPC (`watch:batch`) to main, which fills
release/environment/dist and sends them with its own transport. Renderer errors get tags `process_type=renderer`
(plus the older `process=renderer`) and `contexts.electron = {process_type, window_id, web_contents_id, url, electron,
chrome, node}` from the IPC sender; main's recent breadcrumbs (up to `mainBreadcrumbsInRenderer`, default 30,
categories `electron.*`) are merged in by timestamp. Replay chunks keep the renderer's session/window ids; chunks over
the v1 per-item cap are split. Each full snapshot is followed by an rrweb custom event
`{type: 5, data: {tag: "electron", payload: {process_type: "renderer", window_id, web_contents_id}}}`.

**Main.** Main errors get `process_type=browser` (Electron's name for main) and the same versions context. Lifecycle
breadcrumbs: app `ready`, `browser-window-created`, window `unresponsive`/`responsive`, webContents
`did-finish-load` / `did-fail-load` / `unresponsive`, `render-process-gone` (reason, exitCode) and `child-process-gone`
(type, reason, exitCode) — `lifecycleBreadcrumbs: false` turns them off. `will-quit` is held until the queue is sent
(`flushOnQuit`, up to `shutdownTimeout`).

**Native crashes.** `init` starts `crashReporter` with `submitURL: {host}/v1/minidump?k=<key>`, `uploadToServer`
(follows `setEnabled`), `compress: true`, `rateLimit: false` and `globalExtra: {release, environment, distinct_id}`;
Electron adds `process_type` (`browser`, `renderer`, `gpu-process`, `utility`, …) per process. Crashpad uploads from
its handler process right after the crash (main and renderer crashes alike). Pass `crashReporter: false` to manage
it yourself. Official Electron/Chromium symbols are fetched server-side from symbols.electronjs.org automatically;
upload symbols only for your own native code (`.node` addons, helper executables):

```sh
# mozilla dump_syms (https://github.com/mozilla/dump_syms) from --dump-syms, WATCH_DUMP_SYMS or PATH
watch breakpad upload node_modules/my-addon/build/Release/addon.node --dump-syms /path/to/dump_syms
watch breakpad upload out/MyApp-darwin-arm64/MyApp.app       # walks folders: *.sym, *.node, *.dylib, *.so, Mach-O/ELF executables
watch breakpad upload symbols/                              # existing .sym files are uploaded as they are
watch breakpad upload build/helper.exe                      # Windows: the matching .pdb must sit next to the .exe/.dll
```
Universal Mach-O binaries give one `.sym` per arch (`--arch arm64` limits it); an `X.dSYM` next to a binary is used
for full debug info. Each `.sym` goes to `POST /v1/artifacts?kind=breakpad&debug_id=<MODULE id>&name=<debug file>&code_file=<INFO CODE_ID file or debug file>`.

## Source maps (Vite / Rollup) and the CLI

```ts
// vite.config.ts
import { watchSourcemaps } from "@kit/watch/vite"
plugins: [watchSourcemaps({ project: "myapp", release, deleteSourcemapsAfterUpload: true })]  // WATCH_URL + WATCH_TOKEN (ci) from env
```
After the bundle is written, every JS chunk gets the standard debug-id snippet + `//# debugId=` (existing ids from
other injectors/rolldown are kept), the map gets `debug_id`, maps are uploaded to `/v1/artifacts` and optionally deleted.
Hidden source maps are turned on when the config has none. The SDK attaches `debug_id` per frame; the server maps
frames back to the original file, line, function and context lines.

```sh
export WATCH_URL=http://127.0.0.1:3930 WATCH_TOKEN=… WATCH_PROJECT=myapp
watch sourcemaps inject dist/            # inject debug ids without uploading
watch sourcemaps upload dist/ --release pv@1.2.3 [--delete]
watch dsym upload build/App.app.dSYM     # or a folder; dwarfdump --uuid, one upload per UUID/arch (lipo -thin)
watch proguard upload app/build/outputs/mapping/release/mapping.txt --id <mapping id>
watch breakpad upload <.sym|binary|dir>... [--dump-syms BIN] [--arch A]   # Electron/native: see Electron above
watch issues --status unresolved --since 24h [--query q] [--json]
watch issue MYAPP-12 [--json]        # summary, latest event, in-app frames with context
watch resolve MYAPP-12 --in-release myapp@1.2.4 | --next
watch sql "select event, count(*) from events where ts > strftime('%s','now','-1 day')*1000 group by 1"
```

## Tests

```sh
bun install
bun test test/                          # one file, unit + child-process tests
bunx tsc -p tsconfig.json --noEmit
bun run build && PLAYWRIGHT_BROWSERS_PATH=<browsers dir> bun e2e/run.ts [chromium firefox webkit]
```
`e2e/run.ts` starts `../server` on 127.0.0.1:39501 with a temp data dir, builds
`e2e/app` with the Vite plugin (maps uploaded, then deleted), serves it on :39511, drives the browsers and checks via
`/v1/sql`: `$pageview` (initial + SPA), a custom event, `$autocapture` without input values, the identify merge, a
thrown error with source-mapped frames and the identified user, a replay chunk and `$pageleave` by beacon. It cleans
up after itself.

```sh
cd e2e/runtimes && bun install && cd ../..
bun run build && bun e2e/runtimes/run.ts [workers tanstack-start bun-compile nextjs astro mcp frameworks]   # E2E_VERBOSE=1 for every check
```
Each runtime proof starts its own throwaway `../server` (free port, temp data dir) and prints PASS/FAIL per runtime.

bun run build && bun e2e/electron/run.ts      # or: bun run e2e:electron
```
`e2e/electron/` is a real Electron app (own `package.json` + `bun.lock`, `electron` pinned; the binary is cached in
a cache directory via `ELECTRON_CACHE` / `electron_config_cache`, the runner installs it when
missing). The runner starts `../server` on 127.0.0.1:39631 (fresh temp data dir,
random admin token kept in-process), builds the renderer with Vite + `watchSourcemaps`, and launches the app
(sandbox + contextIsolation, SDK `preload.cjs`) three times: `errors` (renderer throw, renderer and main unhandled
rejections, main throw, replay with a click, clean quit), `crash-main` (`process.crash()` in main) and
`crash-renderer` (`process.crash()` from the sandboxed preload: a real native renderer crash). It prints a PASS/FAIL
table (process_type tags, contexts.electron, source-mapped renderer frame, merged main breadcrumbs, replay chunks
with the electron custom event, two minidump errors with `event.minidump` attachments), copies the dumps to
`<tmp>/watch-electron-dumps/{browser,renderer}-N.dmp`, stops the server and exits 1 on failure.

## AI observability (0.2.0)

Node/Bun: `watch.ai.capture(props)` after `watch.init(...)`; Workers:
`ctx.watch.ai.capture(props)` inside `withWatch`. Both use the normal event queue and
flush lifecycle without loading an AI dependency.

```ts
watch.ai.capture({
  kind: "generation", traceId: "request-123", model: "gpt-4o-mini", provider: "openai",
  distinctId: "user-123", inputTokens: 1000, outputTokens: 200,
  cacheReadTokens: 400, latency: 1.2, ttft: 0.2,
})
```

Kinds: `generation` (default), `embedding`, `span`, `trace`. Use shared `traceId`, unique
`spanId` and `parentId` for hierarchy. Latency/TTFT are **seconds**. Input/output content
is off by default; `captureContent: true` enables best-effort secret/email scrubbing,
`redact(value)` adds application-specific scrubbing and `privacyMode: true` always
omits content. Never put secrets in arbitrary metadata.

For Vercel AI SDK, install the optional `ai` peer (>=5), then:

```ts
import { withWatchAI } from "@kit/watch/ai"
const observedModel = withWatchAI(model, { watch, traceId: "request-123", distinctId: "user-123" })
// Use observedModel in generateText / streamText.
```

`watchAIMiddleware(options)` is available for direct `wrapLanguageModel` composition.
Generate, consumed-stream completion, errors and cancellation are observed without
altering application results; telemetry callback failures are swallowed. Real integration
is tested against AI SDK 5; newer usage shapes are unit-tested but later SDK major
versions still need runtime verification.

Watch computes model costs server-side from its maintained price table (client costs are
fallbacks). Unknown models without client cost retain null costs, not free calls. Dashboard
costs exclude unpriced calls and are estimates, not provider invoices. Server trace content
visibility is independently off by default; that read-time mask does **not** remove raw
third-party content from storage or authorized SQL readers. See [AI contract](../docs/AI.md)
for token/cache semantics, price refreshes, redaction limits, APIs and `watch ai` CLI.

This AI section supersedes the older blanket "spans not covered" statement above for
LLM generation/span/trace/embedding events; it does not add general distributed tracing.
