// @kit/watch/tanstack-start: error capture for TanStack Start (React/Solid) without importing @tanstack/*.
// The capture function is passed in, so the same helpers work with @kit/watch/node and /worker.
//
// Where TanStack Start (1.16x) surfaces server errors:
// - server functions: the function-middleware chain rethrows the handler's error through `next()`, then Start
//   serializes it into the RPC response (request middleware never sees it) -> `watchMiddleware` as function middleware.
// - SSR loader / beforeLoad errors: the router catches them, stores them on the match (status "error") and renders
//   the errorComponent with HTTP 500; nothing is thrown -> `watchStreamHandler` reads the matches after router.load.
// - SSR render errors: React's stream `onError` only logs them via console.error ("Error in renderToReadableStream:")
//   and the client re-renders -> `watchStreamHandler({ consoleErrors: true })` (default) picks those up.
// - errors thrown out of request middleware, server routes or the shell render -> `watchMiddleware` as request
//   middleware (createStart({ requestMiddleware })).
// Redirects and notFound() are control flow and never captured; the same error object is captured at most once.

type Mechanism = { type: string; handled: boolean }
/** `captureException` from @kit/watch/node or /worker (or anything with that shape) */
export type CaptureFn = (err: unknown, hint?: { mechanism?: Partial<Mechanism>; level?: "fatal" | "error" | "warning" | "info" | "debug"; contexts?: Record<string, unknown>; tags?: Record<string, unknown> }) => unknown
export type TanStackStartOptions = {
  /** awaited after a capture, before the error is rethrown (e.g. `() => watch.flush(2000)` on short-lived hosts).
   * Not needed on long-running Bun/Node (errors are sent right away) or Workers (withWatch flushes in waitUntil). */
  flush?: () => unknown
  /** capture React SSR render errors that TanStack only logs (patches console.error once). Default true */
  consoleErrors?: boolean
}

const MECH_FN = "auto.function.tanstack_start"
const MECH_HTTP = "auto.http.tanstack_start"
const seen = new WeakSet<object>()

/** TanStack redirects are Responses with `options`; notFound() objects carry isNotFound */
function isControlFlow(e: unknown): boolean {
  if (typeof Response !== "undefined" && e instanceof Response) return true
  const o = e as { isNotFound?: unknown; isRedirect?: unknown } | null
  return !!o && typeof o === "object" && (o.isNotFound === true || o.isRedirect === true)
}

/** capture once per error object; returns true when it was sent to `capture` */
function report(capture: CaptureFn, err: unknown, type: string, extra?: { contexts?: Record<string, unknown>; tags?: Record<string, unknown> }): boolean {
  if (err == null || isControlFlow(err)) return false
  if (typeof err === "object") {
    if (seen.has(err)) return false
    seen.add(err)
  }
  try { capture(err, { mechanism: { type, handled: false }, level: "error", ...extra }) } catch { /* never break the app */ }
  return true
}
async function flushQuietly(o?: TanStackStartOptions) {
  if (!o?.flush) return
  try { await o.flush() } catch { /* */ }
}

type MiddlewareCtx = { next: (...a: any[]) => any; request?: Request; pathname?: string; handlerType?: string; method?: string; serverFnMeta?: unknown; [k: string]: unknown }

/** Server callback for `createMiddleware({ type: "function" }).server(...)` (server functions) or
 * `createMiddleware().server(...)` (request middleware): captures what `next()` throws, then rethrows.
 * @example
 * const watchFn = createMiddleware({ type: "function" }).server(watchMiddleware(watch.captureException))
 * const watchReq = createMiddleware().server(watchMiddleware(watch.captureException))
 * export const startInstance = createStart(() => ({ requestMiddleware: [watchReq], functionMiddleware: [watchFn] }))
 */
export function watchMiddleware<C extends MiddlewareCtx>(capture: CaptureFn, o?: TanStackStartOptions) {
  return async (ctx: C): Promise<Awaited<ReturnType<C["next"]>>> => {
    try {
      return await ctx.next()
    } catch (e) {
      // request middleware gets { request, pathname, handlerType }; function middleware gets { data, method, ... }
      const isRequest = typeof ctx.handlerType === "string" && typeof ctx.pathname === "string"
      const tags = isRequest ? { "tanstack.handler": ctx.handlerType } : { "tanstack.handler": "serverFn" }
      if (report(capture, e, isRequest ? MECH_HTTP : MECH_FN, { tags })) await flushQuietly(o)
      throw e
    }
  }
}

// ------------------------------------------------------------------ SSR
type RouterLike = {
  stores?: { matches?: { get(): unknown } }
  state?: { matches?: unknown }
}
type MatchLike = { routeId?: string; status?: string; error?: unknown; pathname?: string }
type HandlerCtx = { request: Request; router: RouterLike; responseHeaders?: unknown; [k: string]: unknown }

function matchesOf(router: RouterLike): MatchLike[] {
  try {
    const m = router.stores?.matches?.get() ?? router.state?.matches
    return Array.isArray(m) ? (m as MatchLike[]) : []
  } catch { return [] }
}

// React SSR render errors are only logged by TanStack (`console.error("Error in renderToReadableStream:", err, info)`).
// One global console.error tap captures those, keyed by the message prefix; everything else passes through untouched.
let currentCapture: CaptureFn | undefined
let tapped = false
function tapConsole(capture: CaptureFn) {
  currentCapture = capture
  if (tapped || typeof console === "undefined") return
  tapped = true
  const orig = console.error.bind(console)
  console.error = (...args: unknown[]) => {
    try {
      if (currentCapture && typeof args[0] === "string" && /^Error in renderTo(ReadableStream|PipeableStream)/.test(args[0]) && args[1] != null) {
        report(currentCapture, args[1], `${MECH_HTTP}.ssr_render`)
      }
    } catch { /* */ }
    orig(...args)
  }
}

/** Wrap the SSR handler callback given to `createStartHandler` (usually `defaultStreamHandler`): captures loader /
 * beforeLoad errors the router rendered into an errorComponent, React SSR render errors, and errors the handler throws.
 * @example
 * export default createServerEntry({ fetch: createStartHandler(watchStreamHandler(defaultStreamHandler, watch.captureException)) })
 */
export function watchStreamHandler<H extends (ctx: any) => any>(handler: H, capture: CaptureFn, o?: TanStackStartOptions): H {
  if (o?.consoleErrors !== false) tapConsole(capture)
  const wrapped = async (ctx: HandlerCtx) => {
    let captured = false
    for (const m of matchesOf(ctx.router)) {
      if (m.status === "error" && m.error != null) {
        captured = report(capture, m.error, `${MECH_HTTP}.ssr`, { tags: { "tanstack.route": m.routeId } }) || captured
      }
    }
    if (captured) await flushQuietly(o)
    try {
      return await handler(ctx)
    } catch (e) {
      if (report(capture, e, `${MECH_HTTP}.ssr`)) await flushQuietly(o)
      throw e
    }
  }
  return wrapped as unknown as H
}

/** For `createRouter({ defaultOnCatch })` on the client: errors caught by route error boundaries
 * (pass the browser SDK's captureException). */
export function watchOnCatch(capture: CaptureFn) {
  return (error: unknown) => { report(capture, error, "auto.function.tanstack_router.on_catch") }
}
