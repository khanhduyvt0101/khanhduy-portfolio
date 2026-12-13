// @kit/watch/react: <ErrorBoundary> and React Router error helpers on top of the browser SDK.
import { Component, createElement, useEffect, type ErrorInfo, type ReactNode } from "react"
import { watch as defaultWatch, type BrowserWatch } from "./browser/index.js"
import type { Scope } from "./core/client.js"

type Fallback = ReactNode | ((p: { error: unknown; resetError: () => void; eventId?: string }) => ReactNode)
export type ErrorBoundaryProps = {
  children?: ReactNode
  fallback?: Fallback
  onError?: (error: unknown, componentStack: string | undefined, eventId: string | undefined) => void
  beforeCapture?: (scope: Scope, error: unknown, componentStack: string | undefined) => void
  onReset?: () => void
  watch?: BrowserWatch
}
type State = { error: unknown; eventId?: string; has: boolean }

export class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
  state: State = { error: null, has: false }
  static getDerivedStateFromError(error: unknown): Partial<State> { return { error, has: true } }
  componentDidCatch(error: unknown, info: ErrorInfo) {
    const w = this.props.watch ?? defaultWatch
    const stack = info?.componentStack ?? undefined
    let eventId: string | undefined
    try {
      w.withScope((s) => {
        s.setContext("react", { componentStack: stack })
        this.props.beforeCapture?.(s, error, stack)
        eventId = w.captureException(error, { mechanism: { type: "react.errorboundary", handled: true } })
      })
    } catch { /* never break rendering */ }
    this.setState({ eventId })
    this.props.onError?.(error, stack, eventId)
  }
  resetError = () => { this.props.onReset?.(); this.setState({ error: null, has: false, eventId: undefined }) }
  render(): ReactNode {
    if (!this.state.has) return this.props.children ?? null
    const f = this.props.fallback
    if (typeof f === "function") return f({ error: this.state.error, resetError: this.resetError, eventId: this.state.eventId })
    return f ?? null
  }
}

export function withErrorBoundary<P extends object>(C: (p: P) => ReactNode, opts: Omit<ErrorBoundaryProps, "children"> = {}) {
  return (p: P) => createElement(ErrorBoundary, opts, createElement(C as never, p))
}

const isRouteResponse = (e: unknown): e is { status: number } =>
  !!e && typeof e === "object" && typeof (e as { status?: unknown }).status === "number" && "statusText" in (e as object) && !(e instanceof Error)

/** React Router `onError` / `handleError`: skips 4xx route responses, captures the rest once */
const seen = new WeakSet<object>()
export function captureRouterError(error: unknown, info?: { request?: Request; location?: { pathname?: string } }, w: BrowserWatch = defaultWatch) {
  if (isRouteResponse(error) && error.status < 500) return undefined
  if (error && typeof error === "object") { if (seen.has(error)) return undefined; seen.add(error) }
  return w.captureException(error, {
    mechanism: { type: "react-router", handled: false },
    extra: info?.location?.pathname ? { pathname: info.location.pathname } : info?.request ? { url: info.request.url } : undefined,
  })
}

/** in a route ErrorBoundary: useRouteErrorCapture(useRouteError()) */
export function useRouteErrorCapture(error: unknown) {
  useEffect(() => { if (error) captureRouterError(error) }, [error])
}
