// import "@kit/watch/electron/preload" in a bundled (or unsandboxed ESM) preload: exposes window.__watch to the
// renderer. Sandboxed preloads cannot import ESM or relative files: point webPreferences.preload at
// "@kit/watch/electron/preload.cjs" instead, or bundle this module into your preload (Vite/esbuild, format cjs).
import { contextBridge, ipcRenderer } from "electron"
import { bridge } from "./ipc.js"

export function exposeWatch() {
  const api = bridge(ipcRenderer)
  try {
    if ((process as { contextIsolated?: boolean }).contextIsolated) contextBridge.exposeInMainWorld("__watch", api)
    else (globalThis as { __watch?: unknown }).__watch = api
  } catch { /* */ }
}
exposeWatch()
