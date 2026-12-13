// Batching transport for POST /v1/batch: bounded queue (drop oldest), timer flush, urgent (error) flush on a
// microtask, replay chunks in their own batches, 413 → halve batch size, 429 → pause for Retry-After (60 s default),
// 401/403 → drop + pause 1 h, 5xx/408/network → exponential backoff with jitter.
import { iso, type Dict } from "./util.js"

export type Item = Dict & { type: string; uuid: string; ts: string }
export type SendResult = { status: number; retryAfter?: string | null }
export type Sender = (body: string | Uint8Array, gzip: boolean) => Promise<SendResult>
export type TransportOptions = {
  send: Sender
  gzip?: ((s: string) => Promise<Uint8Array> | Uint8Array) | null
  sdk: { name: string; version: string }
  flushInterval?: number // ms; 0 = only explicit flush() (Workers)
  flushAt?: number
  maxBatch?: number
  maxQueue?: number
  maxRetries?: number
  maxBatchBytes?: number
  debug?: boolean
}
type Entry = { item: Item; size: number }
type Dropped = Record<string, number>

export function parseRetryAfter(v: string | null | undefined, t = Date.now()): number {
  if (v) {
    const n = Number(v)
    if (Number.isFinite(n) && n >= 0) return n * 1000
    const d = Date.parse(v)
    if (!Number.isNaN(d)) return Math.max(0, d - t)
  }
  return 60_000
}

export const backoff = (n: number) => Math.min(30_000, 1000 * 2 ** n) * (0.75 + Math.random() * 0.5)
/** largest replay item queued (JSON chars). A replay chunk travels alone in a replay-only batch, which the server
 * accepts up to 10 MB on the wire (64 MB inflated): an rrweb full snapshot of a big page with inlined stylesheets is
 * one event of 1-5 MB, and dropping it leaves a session of incremental events nothing can play (docs/REPLAY-QUALITY.md) */
export const MAX_REPLAY_ITEM_BYTES = 8_000_000
const sleep = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); (t as { unref?: () => void }).unref?.() })

export class Transport {
  q: Entry[] = []
  replay: Entry[] = []
  dropped: Dropped = {}
  batchSize: number
  pausedUntil = 0
  pauseKind: "" | "backoff" | "rate" | "auth" = ""
  private retries = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private running: Promise<void> | null = null
  private micro = false
  private warned = false

  constructor(public o: TransportOptions) {
    this.batchSize = o.maxBatch ?? 100
  }

  drop(reason: string, n = 1) { this.dropped[reason] = (this.dropped[reason] ?? 0) + n }

  push(item: Item, urgent = false) {
    let size: number
    try { size = JSON.stringify(item).length } catch { this.drop("invalid"); return }
    const isReplay = item.type === "replay"
    if (size > (isReplay ? MAX_REPLAY_ITEM_BYTES : 256_000) && !(item.type === "error" && item.attachments)) {
      // oversize items: errors lose breadcrumbs/extra first, everything else is dropped
      if (item.type === "error") {
        item = { ...item, breadcrumbs: [], extra: { truncated: true } }
        size = JSON.stringify(item).length
      }
      if (size > 256_000) { this.drop("too_large"); return }
    }
    const q = isReplay ? this.replay : this.q
    const max = isReplay ? 50 : this.o.maxQueue ?? 1000
    while (q.length >= max) { q.shift(); this.drop("queue_full") }
    q.push({ item, size })
    if (urgent || (this.o.flushAt && this.q.length >= this.o.flushAt)) {
      if (!this.micro) { this.micro = true; queueMicrotask(() => { this.micro = false; void this.run() }) }
    } else this.schedule(this.o.flushInterval ?? 3000)
  }

  get size() { return this.q.length + this.replay.length }

  private schedule(ms: number) {
    if (this.timer || !ms) return
    this.timer = setTimeout(() => { this.timer = null; void this.run() }, ms)
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  // Take the next batch: regular items first (by count and bytes), else one replay chunk alone.
  take(maxBytes = this.o.maxBatchBytes ?? (this.o.gzip ? 3_000_000 : 900_000)): Entry[] {
    if (this.q.length) {
      let n = 0
      let bytes = 0
      while (n < this.q.length && n < this.batchSize && (n === 0 || bytes + this.q[n].size <= maxBytes)) bytes += this.q[n++].size
      return this.q.splice(0, n)
    }
    return this.replay.length ? this.replay.splice(0, 1) : []
  }

  body(entries: Entry[]): string {
    const b: Dict = { v: 1, sdk: this.o.sdk, sent_at: iso(), items: entries.map((e) => e.item) }
    if (Object.keys(this.dropped).length) { b.dropped = this.dropped; this.dropped = {} }
    return JSON.stringify(b)
  }

  private requeue(entries: Entry[]) {
    ;(entries.every((e) => e.item.type === "replay") ? this.replay : this.q).unshift(...entries)
  }

  run(): Promise<void> {
    if (!this.running) this.running = this.loop().finally(() => { this.running = null })
    return this.running
  }

  private async loop() {
    for (;;) {
      const t = Date.now()
      if (t < this.pausedUntil) { this.schedule(this.pausedUntil - t); return }
      const batch = this.take()
      if (!batch.length) return
      const json = this.body(batch)
      let res: SendResult
      try {
        let payload: string | Uint8Array = json
        let gz = false
        if (this.o.gzip && json.length > 1024) {
          try { payload = await this.o.gzip(json); gz = true } catch { payload = json }
        }
        res = await this.o.send(payload, gz)
      } catch {
        res = { status: 0 }
      }
      const s = res.status
      if (s >= 200 && s < 300) { this.retries = 0; this.pauseKind = ""; continue }
      if (s === 413) {
        if (batch.length > 1) { this.batchSize = Math.max(1, Math.floor(batch.length / 2)); this.requeue(batch) }
        else this.drop("too_large")
        continue
      }
      if (s === 429) {
        this.requeue(batch)
        this.pause(parseRetryAfter(res.retryAfter), "rate")
        continue
      }
      if (s === 401 || s === 403) {
        this.drop("unauthorized", batch.length)
        if (!this.warned && this.o.debug !== false) { this.warned = true; try { console.warn(`[watch] ingest key rejected (${s}); pausing 1 h`) } catch { /* */ } }
        this.pause(3600_000, "auth")
        continue
      }
      if (s === 0 || s === 408 || s >= 500) {
        if (++this.retries > (this.o.maxRetries ?? 10)) { this.retries = 0; this.drop("send_failed", batch.length); continue }
        this.requeue(batch)
        this.pause(backoff(this.retries - 1), "backoff")
        continue
      }
      this.drop("rejected", batch.length) // 400/404/...: permanent
    }
  }

  private pause(ms: number, kind: "backoff" | "rate" | "auth") {
    this.pausedUntil = Date.now() + ms
    this.pauseKind = kind
  }

  // Send everything queued and wait for in-flight sends (an urgent send may already have taken the whole queue;
  // Workers cancel it when the invocation ends unless this promise covers it); waits through retry backoff while
  // the deadline allows. true = queue is empty.
  async flush(timeout = 2000): Promise<boolean> {
    const deadline = Date.now() + timeout
    const work = (async () => {
      while ((this.size || this.running) && Date.now() < deadline) {
        const wait = this.pausedUntil - Date.now()
        if (wait > 0) {
          if (this.pauseKind !== "backoff" || Date.now() + wait > deadline) return
          await sleep(wait)
        }
        await this.run()
      }
    })()
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([work, new Promise<void>((r) => { timer = setTimeout(r, timeout); (timer as { unref?: () => void }).unref?.() })])
    if (timer) clearTimeout(timer)
    return this.size === 0
  }

  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null }
}
