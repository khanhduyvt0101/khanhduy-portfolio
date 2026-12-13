type Mechanism = {
    type: string;
    handled: boolean;
};
/** `captureException` from @kit/watch/node or /worker (or anything with that shape) */
export type CaptureFn = (err: unknown, hint?: {
    mechanism?: Partial<Mechanism>;
    level?: "fatal" | "error" | "warning" | "info" | "debug";
    contexts?: Record<string, unknown>;
    tags?: Record<string, unknown>;
}) => unknown;
export type TanStackStartOptions = {
    /** awaited after a capture, before the error is rethrown (e.g. `() => watch.flush(2000)` on short-lived hosts).
     * Not needed on long-running Bun/Node (errors are sent right away) or Workers (withWatch flushes in waitUntil). */
    flush?: () => unknown;
    /** capture React SSR render errors that TanStack only logs (patches console.error once). Default true */
    consoleErrors?: boolean;
};
type MiddlewareCtx = {
    next: (...a: any[]) => any;
    request?: Request;
    pathname?: string;
    handlerType?: string;
    method?: string;
    serverFnMeta?: unknown;
    [k: string]: unknown;
};
/** Server callback for `createMiddleware({ type: "function" }).server(...)` (server functions) or
 * `createMiddleware().server(...)` (request middleware): captures what `next()` throws, then rethrows.
 * @example
 * const watchFn = createMiddleware({ type: "function" }).server(watchMiddleware(watch.captureException))
 * const watchReq = createMiddleware().server(watchMiddleware(watch.captureException))
 * export const startInstance = createStart(() => ({ requestMiddleware: [watchReq], functionMiddleware: [watchFn] }))
 */
export declare function watchMiddleware<C extends MiddlewareCtx>(capture: CaptureFn, o?: TanStackStartOptions): (ctx: C) => Promise<Awaited<ReturnType<C["next"]>>>;
/** Wrap the SSR handler callback given to `createStartHandler` (usually `defaultStreamHandler`): captures loader /
 * beforeLoad errors the router rendered into an errorComponent, React SSR render errors, and errors the handler throws.
 * @example
 * export default createServerEntry({ fetch: createStartHandler(watchStreamHandler(defaultStreamHandler, watch.captureException)) })
 */
export declare function watchStreamHandler<H extends (ctx: any) => any>(handler: H, capture: CaptureFn, o?: TanStackStartOptions): H;
/** For `createRouter({ defaultOnCatch })` on the client: errors caught by route error boundaries
 * (pass the browser SDK's captureException). */
export declare function watchOnCatch(capture: CaptureFn): (error: unknown) => void;
export {};
