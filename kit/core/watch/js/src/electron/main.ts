// Electron main process: the Node SDK + native crashes via crashReporter (minidumps to {host}/v1/minidump) +
// renderer items over IPC + lifecycle breadcrumbs. Runtime toggle: setEnabled(false) stops sending and minidump
// uploads (getClient()?.getOptions().enabled reads it).
// Main errors carry tag process_type=browser (Electron's name for main); renderer errors arriving over IPC carry
// process_type=renderer, contexts.electron {window_id, web_contents_id, url, versions} and main's recent breadcrumbs.
import { createRequire } from "node:module"
import type { Breadcrumb } from "../core/client.js"
import { scrubUrl, type Dict } from "../core/util.js"
import * as node from "../node.js"
import { CHANNEL, ENABLED_CHANNEL, INFO_CHANNEL, receive, RENDERER_TAGS, type ElectronContext } from "./ipc.js"

export type ElectronOptions = node.NodeOptions & {
  crashReporter?: boolean
  productName?: string
  distinctId?: string
  /** app / window / webContents lifecycle breadcrumbs. Default true */
  lifecycleBreadcrumbs?: boolean
  /** main breadcrumbs merged into each renderer error. Default 30 (0 = off) */
  mainBreadcrumbsInRenderer?: number
  /** hold app quit (will-quit) until queued items are sent, up to shutdownTimeout. Default true */
  flushOnQuit?: boolean
}
type WebContents = { id: number; getURL?(): string; on?(ev: string, fn: (...a: never[]) => void): unknown }
type Ev = { returnValue?: unknown; sender?: WebContents; preventDefault?(): void }
type Emitter = { on(ev: string, fn: (...a: never[]) => void): unknown }
export type ElectronDeps = {
  crashReporter?: { start(o: Record<string, unknown>): void; addExtraParameter?(k: string, v: string): void; setUploadToServer?(on: boolean): void }
  ipcMain?: { on(ch: string, fn: (e: Ev, ...a: unknown[]) => void): void }
  app?: Emitter & { quit?(): void; isReady?(): boolean }
  BrowserWindow?: { fromWebContents?(wc: unknown): { id: number } | null | undefined }
}
let deps: ElectronDeps = {}
let client: ReturnType<typeof node.init> | undefined
let opts: ElectronOptions | undefined

function loadElectron(): ElectronDeps {
  try { return createRequire(import.meta.url)("electron") as ElectronDeps } catch { return {} }
}

export const minidumpUrl = (host: string, key: string) => `${host.replace(/\/+$/, "")}/v1/minidump?k=${encodeURIComponent(key)}`

function versions(): Dict {
  const v = ((globalThis as { process?: { versions?: Record<string, string> } }).process?.versions ?? {})
  return { electron: v.electron, chrome: v.chrome, node: v.node }
}
export const mainContext = (): ElectronContext => ({ process_type: "browser", ...versions() })
/** contexts.electron for an IPC sender (a renderer's webContents) */
export function senderContext(e: Ev | undefined): ElectronContext {
  const wc = e?.sender
  let windowId: number | null = null
  let url: string | undefined
  try { windowId = wc ? deps.BrowserWindow?.fromWebContents?.(wc)?.id ?? null : null } catch { /* destroyed */ }
  try { const u = wc?.getURL?.(); if (u) url = scrubUrl(u) } catch { /* */ }
  return { process_type: "renderer", window_id: windowId, web_contents_id: wc?.id, ...(url ? { url } : {}), ...versions() }
}

function crumb(category: string, message: string, data?: Dict, level: Breadcrumb["level"] = "info") {
  client?.addBreadcrumb({ type: "default", category, message, level, ...(data ? { data } : {}) })
}
const mainCrumbs = () => {
  const n = opts?.mainBreadcrumbsInRenderer ?? 30
  return n > 0 ? node.getIsolationScope().breadcrumbs.slice(-n) : []
}

function lifecycle(app: NonNullable<ElectronDeps["app"]>) {
  const on = (ev: string, fn: (...a: never[]) => void) => { try { app.on(ev, fn) } catch { /* */ } }
  type Win = { id: number; on?(ev: string, fn: () => void): unknown }
  type Gone = { reason?: string; exitCode?: number; type?: string; name?: string; serviceName?: string }
  on("ready", () => crumb("electron.app", "app ready"))
  on("browser-window-created", (_e: unknown, w: Win) => {
    crumb("electron.window", "browser-window-created", { window_id: w?.id })
    try {
      w.on?.("unresponsive", () => crumb("electron.window", "window unresponsive", { window_id: w.id }, "warning"))
      w.on?.("responsive", () => crumb("electron.window", "window responsive again", { window_id: w.id }))
    } catch { /* */ }
  })
  on("web-contents-created", (_e: unknown, wc: WebContents) => {
    try {
      const url = () => { try { return scrubUrl(wc.getURL?.() ?? "") } catch { return "" } }
      wc.on?.("did-finish-load", () => crumb("electron.web-contents", "did-finish-load", { web_contents_id: wc.id, url: url() }))
      wc.on?.("did-fail-load", ((_ev: unknown, code: number, desc: string, u: string, isMainFrame: boolean) =>
        crumb("electron.web-contents", `did-fail-load ${code} ${desc}`, { web_contents_id: wc.id, url: scrubUrl(String(u ?? "")), error_code: code, main_frame: isMainFrame }, "warning")) as (...a: never[]) => void)
      wc.on?.("unresponsive", () => crumb("electron.web-contents", "webContents unresponsive", { web_contents_id: wc.id, url: url() }, "warning"))
    } catch { /* */ }
  })
  on("render-process-gone", (_e: unknown, wc: WebContents, d: Gone) =>
    crumb("electron.render-process-gone", `renderer gone: ${d?.reason}`, { reason: d?.reason, exitCode: d?.exitCode, web_contents_id: wc?.id }, d?.reason === "clean-exit" ? "info" : "error"))
  on("child-process-gone", (_e: unknown, d: Gone) =>
    crumb("electron.child-process-gone", `${d?.type} process gone: ${d?.reason}`, { type: d?.type, reason: d?.reason, exitCode: d?.exitCode, name: d?.name, serviceName: d?.serviceName }, d?.reason === "clean-exit" ? "info" : "error"))
}

let quitting = false
function flushOnQuit(app: NonNullable<ElectronDeps["app"]>) {
  try {
    app.on("will-quit", ((e: Ev) => {
      if (quitting || !client?.transport.size) return
      quitting = true
      e.preventDefault?.()
      void client.flush(opts?.shutdownTimeout ?? 2000).finally(() => { try { app.quit?.() } catch { /* */ } })
    }) as (...a: never[]) => void)
  } catch { /* */ }
}

/** call before app "ready" (crashReporter must start early) */
export function init(o: ElectronOptions, d: ElectronDeps = loadElectron()) {
  deps = d
  opts = o
  quitting = false
  client = node.init({ ...o, service: o.service || "desktop" })
  const g = node.getGlobalScope()
  g.setTag("process_type", "browser")
  g.setContext("electron", mainContext())
  const extra: Record<string, string> = {}
  if (o.release) extra.release = o.release
  if (o.environment) extra.environment = o.environment
  if (o.distinctId) extra.distinct_id = o.distinctId
  if (client.service) extra.service = client.service // server turns unknown minidump fields into tags (tag service)
  if (o.crashReporter !== false && deps.crashReporter) {
    try {
      // process_type / ptype are set by Electron per process; never put them in globalExtra
      deps.crashReporter.start({
        submitURL: minidumpUrl(o.host, o.key), uploadToServer: client.enabled, compress: true, rateLimit: false,
        ignoreSystemCrashHandler: false, globalExtra: extra, ...(o.productName ? { productName: o.productName } : {}),
      })
    } catch (e) { if (o.debug) console.warn("[watch] crashReporter.start failed", e) }
  }
  try {
    deps.ipcMain?.on(CHANNEL, (e, body) => { receive(client, body, RENDERER_TAGS, { context: senderContext(e), breadcrumbs: mainCrumbs() }) })
    deps.ipcMain?.on(ENABLED_CHANNEL, (e) => { e.returnValue = !!client?.enabled })
    deps.ipcMain?.on(INFO_CHANNEL, (e) => { e.returnValue = { ...senderContext(e), ...(client?.service ? { service: client.service } : {}) } })
  } catch { /* */ }
  if (deps.app) {
    if (o.lifecycleBreadcrumbs !== false) lifecycle(deps.app)
    if (o.flushOnQuit !== false) flushOnQuit(deps.app)
  }
  return client
}

export function setEnabled(on: boolean) {
  if (!client) return
  client.opts.enabled = on
  try { deps.crashReporter?.setUploadToServer?.(on) } catch { /* */ }
}
/** user id for minidumps too */
export function setUser(u: node.User | null) {
  node.setUser(u)
  try { if (u?.id != null) deps.crashReporter?.addExtraParameter?.("distinct_id", String(u.id)) } catch { /* */ }
}
export const getClient = () => client
export {
  addAttachment, addBreadcrumb, alias, capture, captureException, captureMessage, close, flush, getCurrentScope, getGlobalScope,
  getIsolationScope, groupIdentify, identify, setContext, setTag, setTags, withIsolationScope, withScope,
} from "../node.js"
