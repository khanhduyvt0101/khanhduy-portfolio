// CommonJS preload for sandboxed renderers (sandbox: true is Electron's default; a sandboxed preload can only
// require("electron") and a few built-ins, no ESM, no relative files). Use it directly:
//   webPreferences: { preload: require.resolve("@kit/watch/electron/preload.cjs"), contextIsolation: true, sandbox: true }
// or bundle `import "@kit/watch/electron/preload"` into your own preload. Exposes window.__watch.
// Same bridge as ipc.ts (keep the channel names in sync).
;(() => {
  type Ipc = { send(ch: string, ...a: unknown[]): void; sendSync(ch: string, ...a: unknown[]): unknown }
  const electron = require("electron") as { contextBridge: { exposeInMainWorld(k: string, v: unknown): void }; ipcRenderer: Ipc }
  const ipc = electron.ipcRenderer
  const api = {
    send: (body: string) => { try { ipc.send("watch:batch", String(body)) } catch { /* */ } },
    enabled: () => { try { return ipc.sendSync("watch:enabled") !== false } catch { return true } },
    info: () => {
      try { const v = ipc.sendSync("watch:info"); return v && typeof v === "object" && !Array.isArray(v) ? v : null } catch { return null }
    },
  }
  try {
    if ((process as { contextIsolated?: boolean }).contextIsolated) electron.contextBridge.exposeInMainWorld("__watch", api)
    else (globalThis as { __watch?: unknown }).__watch = api
  } catch { /* */ }
})()
