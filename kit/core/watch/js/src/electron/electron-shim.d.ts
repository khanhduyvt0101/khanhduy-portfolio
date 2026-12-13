// Minimal types so the package builds without electron installed (it is the app's dependency).
declare module "electron" {
  export const contextBridge: { exposeInMainWorld(key: string, api: unknown): void }
  export const ipcRenderer: { send(ch: string, ...a: unknown[]): void; sendSync(ch: string, ...a: unknown[]): unknown }
}
