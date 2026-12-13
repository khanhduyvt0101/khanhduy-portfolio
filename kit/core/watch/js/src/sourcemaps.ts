// Debug-id injection and artifact upload, shared by the Vite/Rollup plugin and the `watch` CLI.
// The runtime snippet, the `//# debugId=` comment and the sha256 → UUID derivation are from
// getsentry/sentry-javascript packages/bundler-plugins (MIT, Copyright (c) 2012 Functional Software, Inc. dba
// Sentry), so bundles injected by sentry-cli or Sentry's plugins and ours look the same to the SDK.
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { gzipSync } from "node:zlib"
import { normalizeDebugId } from "./core/util.ts"

export { normalizeDebugId }

export function stringToUUID(s: string): string {
  const h = createHash("sha256").update(s).digest("hex")
  const v = ["8", "9", "a", "b"][h.substring(16, 17).charCodeAt(0) % 4]
  return `${h.substring(0, 8)}-${h.substring(8, 12)}-4${h.substring(13, 16)}-${v}${h.substring(17, 20)}-${h.substring(20, 32)}`.toLowerCase()
}
export const snippet = (id: string) =>
  `;!function(){try{var e="undefined"!=typeof globalThis?globalThis:"undefined"!=typeof window?window:"undefined"!=typeof global?global:"undefined"!=typeof self?self:{};var n=(new e.Error).stack;n&&(e._sentryDebugIds=e._sentryDebugIds||{},e._sentryDebugIds[n]="${id}",e._sentryDebugIdIdentifier="sentry-dbid-${id}");}catch(e){}}();`

const DEBUG_ID_COMMENT = /\/\/# debugId=([a-fA-F0-9-]+)(?![\s\S]*\/\/# debugId=)/m
const MAP_URL = /\/\/[#@] sourceMappingURL=(\S+)\s*$/m

export function findMap(jsPath: string, code: string): string | null {
  const m = code.match(MAP_URL)
  if (m && !m[1].startsWith("data:")) {
    const p = resolve(dirname(jsPath), decodeURIComponent(m[1].split("?")[0]))
    if (existsSync(p)) return p
  }
  return existsSync(jsPath + ".map") ? jsPath + ".map" : null
}

/** Inject (idempotent): snippet as the first statement, `//# debugId=` at the end, debug_id/debugId in the map.
 * The snippet goes on its own line, so the map only needs one empty line added at the same place. */
export function injectFile(jsPath: string): { debugId: string; map: string | null; changed: boolean } {
  const code = readFileSync(jsPath, "utf8")
  const mapPath = findMap(jsPath, code)
  const mapText = mapPath ? readFileSync(mapPath, "utf8") : null
  const hasSnippet = code.slice(0, 6000).includes("_sentryDebugIdIdentifier")
  // a bundler's own id (Bun: 32 uppercase hex) is kept but canonicalised, so the snippet, the map and the upload agree
  const existing = normalizeDebugId(code.slice(-500).match(DEBUG_ID_COMMENT)?.[1])
  const debugId = existing ?? (hasSnippet ? normalizeDebugId(code.slice(0, 6000).match(/sentry-dbid-([0-9a-fA-F-]{32,36})/)?.[1]) : undefined) ?? stringToUUID(code + (mapText ?? ""))
  let out = code
  let changed = false
  let insertLine = -1
  if (!hasSnippet) {
    const lines = out.split("\n")
    // keep a hashbang or a "use strict" directive first
    insertLine = /^(#!|\s*["']use strict["'];?\s*$)/.test(lines[0]) ? 1 : 0
    lines.splice(insertLine, 0, snippet(debugId))
    out = lines.join("\n")
    changed = true
  }
  if (!existing) { out = out.replace(/\n?$/, `\n//# debugId=${debugId}\n`); changed = true }
  if (changed) writeFileSync(jsPath, out)
  if (mapPath && mapText) {
    try {
      const map = JSON.parse(mapText)
      if (insertLine >= 0 && typeof map.mappings === "string") {
        const parts = map.mappings.split(";")
        while (parts.length < insertLine) parts.push("")
        parts.splice(insertLine, 0, "")
        map.mappings = parts.join(";")
      }
      if (insertLine >= 0 || map.debug_id !== debugId || map.debugId !== debugId) {
        map.debug_id = debugId
        map.debugId = debugId
        writeFileSync(mapPath, JSON.stringify(map))
      }
    } catch { /* not a JSON map: leave it */ }
  }
  return { debugId, map: mapPath, changed }
}

export function walk(dir: string, test: (p: string) => boolean, depth = 12): string[] {
  const out: string[] = []
  let ents: string[] = []
  try { ents = readdirSync(dir) } catch { return out }
  for (const e of ents) {
    if (e === "node_modules" || e.startsWith(".")) continue
    const p = join(dir, e)
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory()) { if (depth > 0) out.push(...walk(p, test, depth - 1)) } else if (test(p)) out.push(p)
  }
  return out
}

export const isJs = (p: string) => /\.(m?js|cjs)$/.test(p)

export function injectDir(dir: string) {
  return walk(dir, isJs).map((f) => ({ file: f, ...injectFile(f) }))
}


export type UploadOpts = { url: string; token: string; project: string; release?: string; fetch?: typeof fetch }
/** Origin for artefact uploads: WATCH_UPLOAD_URL when set, else the configured url. Uploads are big one-shot bodies;
 * a deploy host whose API origin is a slow private link (reads are small) can send them through the public HTTPS
 * ingest origin instead, which takes the body at full speed. */
export const uploadOrigin = (url: string, env: Record<string, string | undefined> = typeof process === "undefined" ? {} : process.env) =>
  (env.WATCH_UPLOAD_URL || url).replace(/\/+$/, "")

export async function uploadArtifact(o: UploadOpts, params: Record<string, string>, body: Uint8Array | string): Promise<{ ok: boolean; status: number; text: string }> {
  const q = new URLSearchParams({ project: o.project, ...params })
  const r = await (o.fetch ?? fetch)(`${uploadOrigin(o.url)}/v1/artifacts?${q}`, {
    method: "POST", headers: { authorization: `Bearer ${o.token}`, "content-type": "application/octet-stream", "content-encoding": "gzip" },
    body: gzipSync(body) as unknown as BodyInit,
  })
  return { ok: r.ok, status: r.status, text: await r.text().catch(() => "") }
}

/** A failure worth asking again: no answer (connection reset, timeout, DNS), 408, 429 or a server error. */
export const retryableStatus = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500

export type RetryOpts = {
  /** Pauses before attempts 2, 3, ... (default 1, 2, 4, 8 s; a random 0-50% is added to each). */
  delaysMs?: number[]
  sleep?: (ms: number) => Promise<void>
  log?: (s: string) => void
}
export const UPLOAD_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000]

/** `uploadArtifact` that asks again with backoff when the answer is retryable (a busy server resets connections or
 * answers 503 under load). Never throws: a network error is `status 0`. `retries` = attempts beyond the first. */
export async function uploadArtifactWithRetry(o: UploadOpts & { retry?: RetryOpts }, params: Record<string, string>, body: Uint8Array | string, label = params.name ?? params.debug_id ?? params.kind ?? "artifact"): Promise<{ ok: boolean; status: number; text: string; retries: number }> {
  const delays = o.retry?.delaysMs ?? UPLOAD_RETRY_DELAYS_MS
  const sleep = o.retry?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  for (let attempt = 0; ; attempt++) {
    const r = await uploadArtifact(o, params, body).catch((e) => ({ ok: false, status: 0, text: String(e) }))
    const delay = delays[attempt]
    if (r.ok || delay === undefined || !retryableStatus(r.status)) return { ...r, retries: attempt }
    o.retry?.log?.(`retry ${label}: ${r.status || r.text.slice(0, 80)}, again in ${delay} ms`)
    await sleep(delay + Math.floor(Math.random() * delay * 0.5))
  }
}

/** Upload every *.map under dir: by debug id when the map has one, else by release + `~/<path>`.
 * `concurrency` maps at once (default 4: big maps in parallel are what makes a loaded server reset connections),
 * each retried with backoff on a network error, 408, 429 or 5xx. */
export async function uploadDir(dir: string, o: UploadOpts & { deleteAfter?: boolean; maps?: string[]; log?: (s: string) => void; concurrency?: number; retry?: RetryOpts }) {
  const maps = o.maps ?? walk(dir, (p) => p.endsWith(".map"))
  const res = { uploaded: 0, skipped: 0, failed: [] as string[], retries: 0 }
  const retry: RetryOpts = { log: o.log, ...o.retry }
  const one = async (m: string) => {
    const text = readFileSync(m, "utf8")
    let id: string | undefined
    try { const j = JSON.parse(text); id = normalizeDebugId(j.debug_id ?? j.debugId) } catch { res.failed.push(`${m}: not JSON`); return }
    const name = "~/" + relative(dir, m).split(sep).join("/")
    const params: Record<string, string> = id ? { kind: "sourcemap", debug_id: id } : o.release ? { kind: "sourcemap", release: o.release, name } : {}
    // no JS file references this map (inject found none), so it can't be matched: with --delete don't ship it either
    if (!params.kind) { res.skipped++; o.log?.(`skip ${name}: no debug id and no --release${o.deleteAfter ? " (deleted)" : ""}`); if (o.deleteAfter) unlinkSync(m); return }
    if (id && o.release) Object.assign(params, { release: o.release, name })
    const r = await uploadArtifactWithRetry({ ...o, retry }, params, text, name)
    res.retries += r.retries
    if (r.ok) { res.uploaded++; o.log?.(`uploaded ${name}${id ? ` (${id})` : ""}`); if (o.deleteAfter) unlinkSync(m) } else res.failed.push(`${name}: ${r.status} ${r.text.slice(0, 200)}`)
  }
  const queue = [...maps]
  const lanes = Math.max(1, Math.min(o.concurrency ?? 4, queue.length))
  await Promise.all(Array.from({ length: lanes }, async () => { for (let m = queue.shift(); m; m = queue.shift()) await one(m) }))
  return res
}
