// Source maps of a release in ONE request (a few for very big releases), the uploader every release script shares
// (the `watch sourcemaps upload` CLI, the Vite plugin, the web pack's deploy). Why: one POST + one database write
// per map (100+ per release) met `storage busy` 503s and server restarts; a release then failed or lost maps.
//
//   uploadBundle   gzip'd JSON `{ release, maps }` to POST /v1/artifacts/bundle, retried with backoff on network
//                  errors, 408, 429 and 5xx for about 2.5 min (a server restart takes ~1 min), then verified with
//                  GET (Watch lists the sha256 of every part it stored). Idempotent: a part sent twice is a no-op.
//   shipSourceMaps uploadBundle, and when it still fails: the parts go to a pending queue on disk (the spool),
//                  the hooks hear `failed`, the caller goes on (a release is never blocked by its maps).
//   flushPending   sends what the spool holds (`watch sourcemaps pending --flush`, hourly on a host timer);
//                  the hooks hear `healed` once a project's queue is empty again.
// Hooks: every executable in WATCH_UPLOAD_HOOKS_DIR (default /etc/kit/sourcemaps-hooks.d), called with
// `<failed|healed> <project> <release> <detail>`; a host routes them to its owner report. Never a secret in them.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, relative, sep } from "node:path"
import { gzipSync } from "node:zlib"
import { normalizeDebugId, retryableStatus, uploadArtifactWithRetry, uploadOrigin, walk } from "./sourcemaps.ts"

export type MapFile = { name: string; debugId?: string; text: string }
export type BundleOpts = {
  url: string
  token: string
  project: string
  release: string
  fetch?: typeof fetch
  log?: (s: string) => void
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** total time for one part, retries included (default 150 s) */
  budgetMs?: number
  /** pauses between attempts (default 2, 4, 8, 16, 30 s, then 30 s again; +0-25% jitter) */
  delaysMs?: number[]
}
export type BundleResult = { ok: boolean; maps: number; parts: number; bytes: number; retries: number; ms: number; error?: string; perFile?: boolean }

/** Compressed size of one request: Watch takes 20 MB bodies; leave room. */
export const PART_BYTES = 12 << 20
export const BUNDLE_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 30_000]

/** Every *.map under dir: by debug id when it has one, else by `~/<path>` (the release keys it). Not JSON: skipped. */
export function collectMaps(dir: string, paths?: string[]): { files: MapFile[]; skipped: string[]; paths: string[] } {
  const files: MapFile[] = []
  const skipped: string[] = []
  const used: string[] = []
  for (const p of paths ?? walk(dir, (x) => x.endsWith(".map"))) {
    const text = readFileSync(p, "utf8")
    const name = "~/" + relative(dir, p).split(sep).join("/")
    let debugId: string | undefined
    try { const j = JSON.parse(text); debugId = normalizeDebugId(j.debug_id ?? j.debugId) } catch { skipped.push(`${name}: not JSON`); continue }
    files.push({ name, debugId, text })
    used.push(p)
  }
  return { files, skipped, paths: used }
}

/** gzip'd parts of at most PART_BYTES each (a single map bigger than that still goes alone). */
export function bundleParts(files: MapFile[], release: string, max = PART_BYTES): Uint8Array[] {
  const pack = (fs: MapFile[]) => new Uint8Array(gzipSync(JSON.stringify({ release, maps: fs.map((f) => ({ name: f.name, debug_id: f.debugId, map: f.text })) }), { level: 6 }))
  const split = (fs: MapFile[]): Uint8Array[] => {
    const gz = pack(fs)
    if (gz.length <= max || fs.length < 2) return [gz]
    const half = Math.ceil(fs.length / 2)
    return [...split(fs.slice(0, half)), ...split(fs.slice(half))]
  }
  return files.length ? split(files) : []
}

export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")

/** Sends the parts, then checks Watch lists every one. Never throws. */
export async function uploadParts(parts: Uint8Array[], o: BundleOpts): Promise<BundleResult & { status: number }> {
  const t0 = (o.now ?? Date.now)()
  const f = o.fetch ?? fetch
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const delays = o.delaysMs ?? BUNDLE_DELAYS_MS
  const now = o.now ?? Date.now
  const q = new URLSearchParams({ project: o.project, release: o.release })
  const base = `${uploadOrigin(o.url)}/v1/artifacts/bundle?${q}`
  const auth = { authorization: `Bearer ${o.token}` }
  const res = { ok: false, maps: 0, parts: parts.length, bytes: parts.reduce((n, p) => n + p.length, 0), retries: 0, ms: 0, status: 0 } as BundleResult & { status: number }
  const ask = async (init: RequestInit, bytes: number) => {
    const timeout = Math.max(60_000, Math.ceil(bytes / 100_000) * 1_000) // >= 100 KB/s, else it is not moving
    try {
      const r = await f(base, { ...init, signal: AbortSignal.timeout(timeout) })
      return { status: r.status, text: await r.text().catch(() => "") }
    } catch (e) { return { status: 0, text: String(e) } }
  }
  const withRetry = async (label: string, init: RequestInit, bytes: number) => {
    const end = now() + (o.budgetMs ?? 150_000)
    for (let attempt = 0; ; attempt++) {
      const r = await ask(init, bytes)
      if ((r.status >= 200 && r.status < 300) || !retryableStatus(r.status)) return r
      const d = delays[Math.min(attempt, delays.length - 1)]
      if (now() + d > end) return r
      res.retries++
      o.log?.(`retry ${label}: ${r.status || r.text.slice(0, 80)}, again in ${Math.round(d / 1000)} s`)
      await sleep(d + Math.floor(Math.random() * d * 0.25))
    }
  }
  const sent: string[] = []
  for (const [i, part] of parts.entries()) {
    const sha = sha256(part)
    const r = await withRetry(`part ${i + 1}/${parts.length}`, { method: "POST", headers: { ...auth, "content-type": "application/gzip", "x-watch-sha256": sha }, body: part as unknown as BodyInit }, part.length)
    res.status = r.status
    if (r.status < 200 || r.status >= 300) return { ...res, ms: now() - t0, error: `${r.status || "network"} ${r.text.slice(0, 200)}` }
    try { res.maps += Number(JSON.parse(r.text).count) || 0 } catch { /* counted by the check below */ }
    sent.push(sha)
  }
  const check = await withRetry("check", { method: "GET", headers: auth }, 0)
  let listed: string[] = []
  try { listed = (JSON.parse(check.text) as { sha256: string }[]).map((x) => x.sha256) } catch { /* not a list */ }
  const missing = sent.filter((s) => !listed.includes(s))
  if (check.status !== 200 || missing.length) return { ...res, status: check.status, ms: now() - t0, error: `check: ${check.status} ${missing.length} of ${sent.length} parts not listed` }
  return { ...res, ok: true, ms: now() - t0 }
}

/** Older Watch servers have no bundle route: the same maps one request each (bounded, retried). */
async function uploadPerFile(files: MapFile[], o: BundleOpts): Promise<BundleResult> {
  const t0 = Date.now()
  const out: BundleResult = { ok: true, maps: 0, parts: 0, bytes: 0, retries: 0, ms: 0, perFile: true }
  for (const m of files) {
    const params: Record<string, string> = m.debugId ? { kind: "sourcemap", debug_id: m.debugId, release: o.release, name: m.name } : { kind: "sourcemap", release: o.release, name: m.name }
    const r = await uploadArtifactWithRetry({ ...o, retry: { log: o.log, sleep: o.sleep } }, params, m.text, m.name)
    out.retries += r.retries
    if (r.ok) out.maps++
    else { out.ok = false; out.error = `${m.name}: ${r.status} ${r.text.slice(0, 200)}` }
  }
  return { ...out, ms: Date.now() - t0 }
}

export async function uploadBundle(files: MapFile[], o: BundleOpts): Promise<BundleResult> {
  const parts = bundleParts(files, o.release)
  if (!parts.length) return { ok: true, maps: 0, parts: 0, bytes: 0, retries: 0, ms: 0 }
  const r = await uploadParts(parts, o)
  // 404 "not found" (not "unknown project") = a Watch without the bundle route
  if (!r.ok && r.status === 404 && !/project/i.test(r.error ?? "")) return uploadPerFile(files, o)
  return r
}

// ---------------------------------------------------------------- pending queue (spool) + hooks

type Env = Record<string, string | undefined>
const env = (): Env => (typeof process === "undefined" ? {} : process.env)
const SHARED_SPOOL = "/var/spool/kit-sourcemaps"

/** WATCH_SPOOL_DIR, else the host's shared spool when it exists and is writable, else the user's state dir. */
export function spoolDir(e: Env = env()): string {
  if (e.WATCH_SPOOL_DIR) return e.WATCH_SPOOL_DIR
  try { accessSync(SHARED_SPOOL, constants.W_OK); return SHARED_SPOOL } catch { /* not on this host */ }
  return join(e.XDG_STATE_HOME || join(homedir(), ".local", "state"), "watch-sourcemaps")
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._@+-]/g, "_").slice(0, 120)
export type Pending = { dir: string; project: string; release: string; url: string; created_at: number; attempts: number; last_error: string; parts: string[] }

export function queuePending(parts: Uint8Array[], o: { project: string; release: string; url: string; error: string }, e: Env = env()): string {
  // one entry per release AND map set: a release that uploads several build dirs queues each of them
  const dir = join(spoolDir(e), safe(o.project), `${safe(o.release)}-${parts.length ? sha256(parts[0]).slice(0, 10) : "empty"}`)
  // a shared spool takes releases of several users (root and service users): project dirs open to all, like the spool
  const pdir = join(spoolDir(e), safe(o.project))
  mkdirSync(pdir, { recursive: true })
  try { chmodSync(pdir, 0o1777) } catch { /* not ours: already shared */ }
  const tmp = `${dir}.tmp-${process.pid}`
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(tmp, { recursive: true })
  const names = parts.map((p, i) => { const n = `part-${i + 1}.json.gz`; writeFileSync(join(tmp, n), p); return n })
  const meta = { project: o.project, release: o.release, url: uploadOrigin(o.url, e), created_at: Date.now(), attempts: 1, last_error: o.error.slice(0, 300), parts: names }
  writeFileSync(join(tmp, "meta.json"), JSON.stringify(meta, null, 1))
  rmSync(dir, { recursive: true, force: true })
  renameSync(tmp, dir)
  return dir
}

export function listPending(project?: string, e: Env = env()): Pending[] {
  const root = spoolDir(e)
  const out: Pending[] = []
  for (const p of existsSync(root) ? readdirSync(root) : []) {
    if (project && p !== safe(project)) continue
    const pdir = join(root, p)
    if (!statSync(pdir).isDirectory()) continue
    for (const r of readdirSync(pdir)) {
      const dir = join(pdir, r)
      try { out.push({ ...JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")), dir }) } catch { /* half-written or foreign */ }
    }
  }
  return out.sort((a, b) => a.created_at - b.created_at)
}

const alertMark = (project: string, e: Env) => join(spoolDir(e), safe(project), ".alerted")

/** Runs every executable hook; a failing or slow hook never fails the upload. */
export function runHooks(event: "failed" | "healed", project: string, release: string, detail: string, e: Env = env(), log?: (s: string) => void) {
  const dir = e.WATCH_UPLOAD_HOOKS_DIR ?? "/etc/kit/sourcemaps-hooks.d"
  if (!existsSync(dir)) return
  for (const h of readdirSync(dir).sort()) {
    const p = join(dir, h)
    try { accessSync(p, constants.X_OK) } catch { continue }
    if (!statSync(p).isFile()) continue
    const r = spawnSync(p, [event, project, release, detail.slice(0, 300)], { timeout: 20_000, stdio: "ignore" })
    if (r.status !== 0) log?.(`hook ${h} ${event}: exit ${r.status ?? r.signal}`)
  }
}

function settle(project: string, release: string, e: Env, log?: (s: string) => void) {
  if (listPending(project, e).length) return
  const mark = alertMark(project, e)
  if (!existsSync(mark)) return
  runHooks("healed", project, release, "source maps uploaded again", e, log)
  unlinkSync(mark)
}

/** Retries the spool (all projects, or one). Uses the caller's token (a host-wide `ci` token on the timer). */
export async function flushPending(o: Omit<BundleOpts, "project" | "release" | "url"> & { url?: string; project?: string; maxAgeDays?: number }, e: Env = env()) {
  const res = { sent: 0, left: 0, expired: 0 }
  for (const p of listPending(o.project, e)) {
    if (Date.now() - p.created_at > (o.maxAgeDays ?? 14) * 86400_000) {
      rmSync(p.dir, { recursive: true, force: true }); res.expired++
      o.log?.(`expired ${p.project} ${p.release} (queued ${new Date(p.created_at).toISOString()})`)
      continue
    }
    const parts = p.parts.map((n) => new Uint8Array(readFileSync(join(p.dir, n))))
    const r = await uploadParts(parts, { ...o, url: o.url || p.url, project: p.project, release: p.release })
    if (r.ok) {
      rmSync(p.dir, { recursive: true, force: true }); res.sent++
      o.log?.(`sent ${p.project} ${p.release}: ${r.maps} maps in ${r.parts} part(s)`)
      settle(p.project, p.release, e, o.log)
    } else {
      res.left++
      writeFileSync(join(p.dir, "meta.json"), JSON.stringify({ ...p, dir: undefined, attempts: p.attempts + 1, last_error: (r.error ?? "").slice(0, 300) }, null, 1))
      o.log?.(`still pending ${p.project} ${p.release}: ${r.error}`)
    }
  }
  return res
}

export type ShipResult = BundleResult & { queued?: string }

/** A loopback upload origin is a test's stand-in server: its failures are not queued and tell no one, unless the
 * test points WATCH_SPOOL_DIR / WATCH_UPLOAD_HOOKS_DIR somewhere itself (product tests run on release hosts too). */
export function testTarget(url: string, e: Env = env()): boolean {
  if (e.WATCH_SPOOL_DIR || e.WATCH_UPLOAD_HOOKS_DIR) return false
  try { return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(new URL(uploadOrigin(url, e)).hostname) } catch { return false }
}

/** The release step: upload, else queue + `failed` hook + a warning. Never throws, never blocks the caller. Maps of
 * `paths` are deleted afterwards when `deleteAfter` (they are in the spool when the upload failed). */
export async function shipSourceMaps(files: MapFile[], o: BundleOpts & { queue?: boolean; deleteAfter?: boolean; paths?: string[] }, e: Env = env()): Promise<ShipResult> {
  const log = o.log ?? ((s: string) => console.log(s))
  let r: ShipResult
  try { r = await uploadBundle(files, { ...o, log }) } catch (err) { r = { ok: false, maps: 0, parts: 0, bytes: 0, retries: 0, ms: 0, error: String(err) } }
  if (r.ok) {
    log(`source maps: ${r.maps} uploaded for ${o.release} in ${r.perFile ? `${files.length} requests (per file: this Watch has no bundle route)` : `${r.parts} request(s), verified`} (${Math.round(r.ms / 100) / 10} s${r.retries ? `, ${r.retries} retries` : ""})`)
    try { if (listPending(o.project, e).length) await flushPending({ ...o, project: o.project, budgetMs: 30_000 }, e); else settle(o.project, o.release, e, log) } catch { /* the timer tries again */ }
  } else if (o.queue !== false && files.length && !testTarget(o.url, e)) {
    try {
      r.queued = queuePending(bundleParts(files, o.release), { project: o.project, release: o.release, url: o.url, error: r.error ?? "" }, e)
    } catch (err) { log(`WARNING: could not queue the maps either: ${err}`) }
    try { writeFileSync(alertMark(o.project, e), o.release, { mode: 0o666 }) } catch { /* another user's mark: already alerted */ }
    runHooks("failed", o.project, o.release, r.error ?? "", e, log)
    log(`WARNING: source map upload failed for ${o.release} (${r.error}); the release goes on. ${r.queued ? `Queued in ${r.queued}: \`watch sourcemaps pending --flush\` sends it (hourly on hosts with the timer).` : ""}`)
  } else log(`WARNING: source map upload failed for ${o.release} (${r.error}); the release goes on.`)
  if (o.deleteAfter) for (const p of o.paths ?? []) try { unlinkSync(p) } catch { /* gone */ }
  return r
}
