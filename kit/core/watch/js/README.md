# watch/js

watch SDK for Workers, browsers and Bun/Node (errors, product events, logs, feedback, cron check-ins) plus the kit
entry points. Package name `@kit/watch` (workspace package, no build step).

| Path | What |
|---|---|
| `kit/worker.ts`, `kit/browser.ts`, `kit/node.ts`, `kit/config.ts`, `kit/events.ts` | Kit entries: one typed config per runtime, typed events. **Use these.** |
| `src/` | Upstream SDK source, verbatim (`../UPSTREAM.json`). Bundlers read it directly |
| `types/` | Generated declarations of `src/`. TypeScript resolves `@kit/watch/*` to these |
| `contract.test.ts` | Wire contract against a fake ingest: `bun test kit/core/watch/js/contract.test.ts` |
| `README.upstream.md` | Full SDK manual (replay, sourcemaps, Electron, Vite plugin, AI capture, tracing) |

Never edit `src/` or `types/` in a product: `bun kit/core/watch/sync.ts --check` lists files that differ from the kit.
## Config (all entries)
```ts
interface KitWatchConfig {
  productId: string;      // fleet id; sent as tag/prop `product`
  environment: string | undefined; // REQUIRED, explicit: production | preview | development | test
  key?: string;           // production ingest key (public, write-only); exists in the production config only
  host?: string;          // ingest host
  release?: string;       // default "dev"
  service?: string;       // default: worker "worker-api", browser "web", node "server"
  force?: string; forceKey?: string; // escape hatch: KIT_WATCH_FORCE (another project) + KIT_WATCH_FORCE_KEY
  sdk?: Partial<SdkOptions>; // beforeSend, ignoreErrors, replay, logs, ... (see README.upstream.md)
}
```
**Production only** (`resolveKitWatch` in `kit/config.ts`, rules in `docs/standards/tracking.md`): items are sent
only with `environment: "production"` + key + host. Anything else, a missing value included, is a no-op; in
`development` names are printed (`[watch off] ...`). A test runner sends only to a loopback host (a local fake).
The browser also needs `productionOrigins: string[]` and sends only from those page origins.

## Events, identity, handled errors (every entry)
```ts
import type { CoreEvents, Track } from "@kit/watch/kit/events";
interface Events extends CoreEvents { export_finished: { format: "pdf" | "csv"; pages: number } } // the catalogue
const track: Track<Events> = kitTrack;          // kitTrack = `track` of this runtime's entry
track("export_finished", { format: "pdf", pages: 3 }, userId?); // wrong name or property: compile error
identifyUser(userId, /* server: anonymousId?, */ { plan }?); // browser links the anonymous history; resetUser()
captureHandled(error, { where: "export" });      // in a catch that does not rethrow
await withCapture({ where: "import_job" }, run); // worker, node: report once, rethrow
```
Core names: `../core-events.json`. `track` and `identifyUser` drop personal-data keys and email-like values. Browser:
`setTrackingAllowed(false)` (opt-out), Do Not Track respected, replay (on through the kit entry with a named profile, rule 17; `mask-all` masks text, inputs, images).
## Workers: `@kit/watch/kit/worker`
```ts
import { kitCron, withKitWatch } from "@kit/watch/kit/worker";
const config = (env: Env) => ({ productId: "acme", key: env.WATCH_KEY, host: env.WATCH_HOST, release: env.APP_RELEASE, environment: env.APP_ENV });
export default withKitWatch(config, {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
  scheduled: (controller, env, ctx) => kitCron(ctx, { slug: "acme-api-cron", schedule: "0 * * * *" }, () => runCron(env)),
});
```

- `withKitWatch(config: (env) => KitWorkerConfig, handler)`: one client per invocation (`ctx.watch`); errors that
  escape `fetch/scheduled/queue/email/tail` are captured and rethrown; the queue is flushed in `waitUntil`.
  Background invocations flush with `backgroundFlushTimeout` (default 15 000 ms) so the last cron check-in is kept.
- `kitCron(ctx, { slug, schedule, marginMinutes = 5, maxRuntimeMinutes = 10, timezone = "UTC" }, job)`: check-ins
  `in_progress` then `ok`/`error` with duration; a missed or failed run opens a watch issue.
- `kitWatch(): RequestWatch | null`: this invocation's client (null when off).
- Module-level calls act on the current invocation and are no-ops when off: `track`, `captureHandled`,
  `captureException(error, { tags? })`, `log.info|warn|error(message, attributes?)`, `feedback({ kind, ... }, distinctId?)`.

## Browser: `@kit/watch/kit/browser`
`initKit({ productId, key, host, release, environment, productionOrigins: ["https://acme.example"] })` once in the
client entry; returns the client or null (SSR, not production, no key). Page views, autocapture, uncaught errors
and web vitals are on by default.

## Bun / Node: `@kit/watch/kit/node`
`initKit({ productId, key, host, environment: process.env.APP_ENV, service: "bot" })` at start (installs the
process-level handlers and the flush on termination signals), `feedback({ kind, text }, userId)`,
`await kitMonitor({ slug, schedule }, job)` (flushes the final check-in), `await shutdown()` before exit.
Servers: `traces: true` starts the tracer; `traceRequest({ method, traceparent, user }, "/route/:id", handle)` = one
SERVER span per request (`wrapHandler` adds the error scope), `setRequestUser(id)` names span and errors, `kitTracer()`.
The package reads no file outside its own directory (`kit/environment.ts` is the config core's vocabulary, copied),
so a server installed from only the workspace packages it depends on starts with it.
## Feedback
`kind` is one of `thumbs | free_text | cancel_reason | paywall_reason | scan_correction`; anything else sends
nothing. `text` is trimmed and capped at 500 characters, `reason` (snake_case code) at 100. watch owns feedback:
do not store it in the product database. Web UI and route: `kit/core/feedback`.

## Wire (asserted by the contract test)
`POST {host}/v1/batch`, `Authorization: Bearer <key>`, JSON (gzip above 1 kB):
`{ v: 1, sdk: { name, version }, sent_at, items: [{ type: "event" | "error" | "log" | "identify" | "check_in", uuid, ts, release, environment, service, ... }] }`.
