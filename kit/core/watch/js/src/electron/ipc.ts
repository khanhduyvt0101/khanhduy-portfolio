// Electron plumbing without importing electron (testable): channel names, the preload bridge, the renderer
// sender and the main-process receiver that re-queues renderer items on the main client.
// Keep the bridge in sync with preload.cts (the CommonJS copy for sandboxed preloads, which cannot import files).
import type { Breadcrumb, Client } from "../core/client.js"
import type { Item, SendResult } from "../core/transport.js"
import { isObj, uuidv7, type Dict } from "../core/util.js"

export const CHANNEL = "watch:batch"
export const ENABLED_CHANNEL = "watch:enabled"
/** sendSync: main answers with the sender's ElectronContext (window id, webContents id, versions) + main's service */
export const INFO_CHANNEL = "watch:info"
export type ElectronContext = {
  process_type: string; window_id?: number | null; web_contents_id?: number; url?: string
  electron?: string; chrome?: string; node?: string; [k: string]: unknown
}
export type Bridge = { send(body: string): void; enabled(): boolean; info?(): ElectronContext | null }
type IpcRenderer = { send(ch: string, ...a: unknown[]): void; sendSync(ch: string, ...a: unknown[]): unknown }

export function bridge(ipc: IpcRenderer): Bridge {
  return {
    send: (body) => { try { ipc.send(CHANNEL, String(body)) } catch { /* */ } },
    enabled: () => { try { return ipc.sendSync(ENABLED_CHANNEL) !== false } catch { return true } },
    info: () => { try { const v = ipc.sendSync(INFO_CHANNEL); return isObj(v) ? (v as ElectronContext) : null } catch { return null } },
  }
}

/** renderer transport: the batch body goes to main over IPC instead of HTTP */
export function ipcSender(b: Bridge | undefined) {
  return async (body: string | Uint8Array): Promise<SendResult> => {
    if (!b) return { status: 0 }
    b.send(typeof body === "string" ? body : new TextDecoder().decode(body))
    return { status: 200 }
  }
}

/** rrweb custom event (type 5) that tags a replay with the renderer it came from */
export function electronReplayEvent(ctx: ElectronContext | null | undefined, t = Date.now()) {
  return { type: 5, timestamp: t, data: { tag: "electron", payload: { process_type: "renderer", window_id: ctx?.window_id ?? null, web_contents_id: ctx?.web_contents_id ?? null } } }
}

// v1 limits: a replay chunk must stay under the transport's per-item cap (1 MB of JSON, one chunk per batch) and
// a batch holds at most 100 items. Oversized renderer chunks are split by events (new uuid, ts nudged for order).
export const MAX_REPLAY_ITEM = 900_000
export function splitReplay(it: Item, max = MAX_REPLAY_ITEM): Item[] {
  const r = it.replay as { seq?: number; events?: unknown[] } | undefined
  const events = Array.isArray(r?.events) ? r!.events : []
  if (JSON.stringify(it).length <= max || events.length < 2) return [it]
  const parts: unknown[][] = []
  let cur: unknown[] = []
  let bytes = 0
  for (const ev of events) {
    const n = JSON.stringify(ev).length
    if (cur.length && bytes + n > max - 2000) { parts.push(cur); cur = []; bytes = 0 }
    cur.push(ev); bytes += n
  }
  if (cur.length) parts.push(cur)
  const t0 = Date.parse(it.ts)
  return parts.map((evs, i) => ({
    ...it, uuid: i === 0 ? it.uuid : uuidv7(), ts: Number.isFinite(t0) ? new Date(t0 + i).toISOString() : it.ts,
    replay: { ...r, seq: (r?.seq ?? 0) * 1000 + i, events: evs },
  }))
}

export type ReceiveMeta = {
  /** contexts.electron for renderer errors (window/webContents ids, url, versions) */
  context?: ElectronContext
  /** main-process breadcrumbs merged into renderer errors (category prefixed "electron.") */
  breadcrumbs?: Breadcrumb[]
  maxBreadcrumbs?: number
}

/** renderer crumbs + main crumbs (category prefixed "electron."), by timestamp, newest `max` kept */
export function mergeCrumbs(own: unknown, main: Breadcrumb[] = [], max = 100): Breadcrumb[] {
  const mine = Array.isArray(own) ? (own.filter(isObj) as Breadcrumb[]) : []
  const theirs = main.map((b) => ({ ...b, category: b.category?.startsWith("electron.") ? b.category : `electron.${b.category ?? "main"}` }))
  return [...mine, ...theirs].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0)).slice(-max)
}

const TYPES = new Set(["event", "error", "identify", "alias", "group", "replay"])
export const RENDERER_TAGS: Record<string, string> = { process: "renderer", process_type: "renderer" }
/** main: accept a renderer batch, fill release/environment, enqueue on the main client. Returns accepted count */
export function receive(client: Client | undefined, body: unknown, extraTags: Record<string, string> = RENDERER_TAGS, meta: ReceiveMeta = {}): number {
  if (!client?.enabled || typeof body !== "string" || body.length > 5_000_000) return 0
  let b: unknown
  try { b = JSON.parse(body) } catch { return 0 }
  if (!isObj(b) || !Array.isArray(b.items)) return 0
  let n = 0
  for (const raw of b.items.slice(0, 100)) {
    if (!isObj(raw) || !TYPES.has(String(raw.type)) || typeof raw.uuid !== "string") continue
    const it = raw as Item
    if (typeof it.ts !== "string") it.ts = new Date().toISOString()
    if (client.opts.release && !it.release) it.release = client.opts.release
    if (client.opts.environment && !it.environment) it.environment = client.opts.environment
    if (client.service && !it.service) it.service = client.service
    if (it.type === "replay") {
      // a chunk needs its session id; the renderer's session/window ids are kept untouched
      if (typeof it.session_id !== "string" || !it.session_id || !isObj(it.replay) || !Array.isArray(it.replay.events)) continue
      for (const part of splitReplay(it)) client.enqueue(part)
      n++
      continue
    }
    if (it.type === "error") {
      it.tags = { ...extraTags, ...(isObj(it.tags) ? it.tags : {}) }
      if (meta.context) {
        const contexts: Dict = isObj(it.contexts) ? it.contexts : {}
        contexts.electron = { ...(isObj(contexts.electron) ? contexts.electron : {}), ...meta.context }
        it.contexts = contexts
      }
      if (meta.breadcrumbs?.length) it.breadcrumbs = mergeCrumbs(it.breadcrumbs, meta.breadcrumbs, meta.maxBreadcrumbs ?? 100)
      if (client.opts.dist && !it.dist) it.dist = client.opts.dist
    }
    client.enqueue(it, it.type === "error")
    n++
  }
  if (isObj(b.dropped)) for (const [k, v] of Object.entries(b.dropped)) if (typeof v === "number") client.transport.drop(k, v)
  return n
}
