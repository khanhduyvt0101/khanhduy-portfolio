// Renderer: the browser SDK with an IPC transport; main owns key, host, release and the network.
// Works with contextIsolation + sandbox: the preload (preload.cjs, or a bundled preload importing ./preload)
// exposes window.__watch. replay: true records with rrweb and tags each full snapshot with an rrweb custom event
// {tag: "electron", payload: {process_type: "renderer", window_id, web_contents_id}}.
import { watch, type BrowserOptions, type ReplayOptions } from "../browser/index.js"
import { electronReplayEvent, ipcSender, type Bridge, type ElectronContext } from "./ipc.js"

let ctx: ElectronContext | null = null
/** the renderer's Electron context as main sees it (window id, webContents id, versions); null without the preload */
export const getElectronContext = () => ctx

export function init(o: Partial<BrowserOptions> = {}) {
  const b = (globalThis as { __watch?: Bridge }).__watch
  try { ctx = b?.info?.() ?? null } catch { ctx = null }
  // service: explicit renderer option, else main's (over the info IPC), else "desktop"
  let service = o.service
  if (ctx && typeof ctx.service === "string") { if (!service) service = ctx.service; ctx = { ...ctx }; delete ctx.service }
  service ||= "desktop"
  let replay = o.replay
  if (replay) {
    const ro: ReplayOptions = typeof replay === "object" ? { ...replay } : {}
    const user = ro.customEvents
    ro.customEvents = () => {
      const mine = (typeof user === "function" ? user() : user) ?? []
      return [electronReplayEvent(ctx).data, ...mine]
    }
    replay = ro
  }
  const w = watch.init({ key: "ipc", host: "ipc://watch", capturePageleave: false, ...o, service, replay, send: ipcSender(b) })
  if (ctx) {
    w.setTag("process_type", "renderer")
    w.setContext("electron", { ...ctx })
  }
  return w
}
export * from "../browser/index.js"
