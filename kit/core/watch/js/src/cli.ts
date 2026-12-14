#!/usr/bin/env node
// watch CLI: CI uploads (source maps, dSYM, ProGuard/R8) and agent commands (issues, issue, resolve, sql).
// Reads WATCH_URL, WATCH_TOKEN, WATCH_PROJECT (flags --url --token --project win).
import { execFileSync } from "node:child_process"
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, extname, join } from "node:path"
import { dsymUpload, parseDwarfdump } from "./dsym.js"
import { collectMaps, flushPending, listPending, shipSourceMaps } from "./bundle.ts"
import { injectDir, uploadArtifactWithRetry, uploadDir } from "./sourcemaps.js"

export { parseDwarfdump }

const USAGE = `usage: watch <command>
  sourcemaps inject <dir>
  sourcemaps upload <dir> [--release R] [--delete] [--strict] [--per-file]
      one request per release (a few for big ones), retried ~2.5 min, verified; on failure the maps are queued and
      the command exits 0 with a WARNING (a release never waits on its maps); --strict exits 1 instead
  sourcemaps pending [--flush] [--json]     the queued uploads; --flush sends them (hourly timer on hosts)
  dsym upload <path.dSYM|dir>
  proguard upload <mapping.txt> --id <mapping id>
  breakpad upload <path...> [--dump-syms BIN] [--arch A]   (.sym files, native binaries, or folders)
  issues [--status unresolved|resolved|ignored|all] [--since 24h] [--query q] [--limit n] [--json]
  issue <SHORT-ID> [--json]
  resolve <SHORT-ID> [--in-release X | --next]
  sql "<select ...>"
common: --project P --url U --token T (or WATCH_PROJECT, WATCH_URL, WATCH_TOKEN)
uploads go to WATCH_UPLOAD_URL instead of WATCH_URL when it is set (e.g. the public HTTPS ingest origin)`

export function parseArgs(argv: string[]) {
  const pos: string[] = []
  const flags: Record<string, string | true> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2)
      if (v !== undefined) flags[k] = v
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") && !["delete", "next", "json", "strict", "per-file", "flush"].includes(k)) flags[k] = argv[++i]
      else flags[k] = true
    } else pos.push(a)
  }
  return { pos, flags }
}

type Cfg = { url: string; token: string; project: string }
class CliError extends Error {}
function cfg(flags: Record<string, string | true>, needProject = true): Cfg {
  const env = process.env
  const url = String(flags.url ?? env.WATCH_URL ?? "")
  const token = String(flags.token ?? env.WATCH_TOKEN ?? "")
  const project = String(flags.project ?? env.WATCH_PROJECT ?? "")
  if (!url) throw new CliError("WATCH_URL (or --url) is required")
  if (!token) throw new CliError("WATCH_TOKEN (or --token) is required")
  if (needProject && !project) throw new CliError("WATCH_PROJECT (or --project) is required")
  return { url: url.replace(/\/+$/, ""), token, project }
}

async function api(c: Cfg, method: string, path: string, body?: unknown): Promise<unknown> {
  const r = await fetch(c.url + path, {
    method, headers: { authorization: `Bearer ${c.token}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await r.text()
  let j: unknown = text
  try { j = JSON.parse(text) } catch { /* plain text */ }
  if (!r.ok) throw new CliError(`${method} ${path}: ${r.status} ${typeof j === "object" && j && "error" in j ? (j as { error: string }).error : text.slice(0, 300)}`)
  return j
}

// ---------------------------------------------------------------- breakpad (.sym) symbols for minidumps

export type SymModule = { os: string; arch: string; debugId: string; debugFile: string; codeId?: string; codeFile?: string }
/** first line `MODULE os arch DEBUGID debug_file`, then optional `INFO CODE_ID ID [CODEFILE]` */
export function parseSymModule(text: string): SymModule | null {
  const lines = text.slice(0, 64_000).split(/\r?\n/, 40)
  const m = lines[0]?.match(/^MODULE (\S+) (\S+) ([0-9A-Fa-f]{32,64}) (.+)$/)
  if (!m) return null
  const mod: SymModule = { os: m[1], arch: m[2], debugId: m[3], debugFile: m[4].trim() }
  for (const l of lines.slice(1)) {
    const c = l.match(/^INFO CODE_ID (\S+)(?: (.+))?$/)
    if (c) { mod.codeId = c[1]; if (c[2]?.trim()) mod.codeFile = c[2].trim(); break }
  }
  return mod
}

type BinKind = "macho" | "fat" | "elf" | "pe"
/** native binary kind by magic bytes */
export function binaryKind(path: string): BinKind | null {
  const b = Buffer.alloc(8)
  let n = 0
  try { const fd = openSync(path, "r"); try { n = readSync(fd, b, 0, 8, 0) } finally { closeSync(fd) } } catch { return null }
  if (n < 4) return null
  const be = b.readUInt32BE(0)
  if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(be)) return "macho"
  // fat Mach-O; 0xcafebabe is also a Java class file, whose next word (version) is >= 45
  if ((be === 0xcafebabe || be === 0xcafebabf) && n >= 8 && b.readUInt32BE(4) < 30) return "fat"
  if (be === 0x7f454c46) return "elf"
  if (b[0] === 0x4d && b[1] === 0x5a) return "pe"
  return null
}

const NATIVE_EXT = /\.(node|dylib|so(\.\d+)*)$/i
const pdbFor = (p: string) => [p.slice(0, -extname(p).length) + ".pdb", p + ".pdb"].find((x) => existsSync(x))
/** .sym files and native binaries under the given paths (folders recurse; symlinks are not followed) */
export function collectBreakpad(paths: string[]) {
  const syms: string[] = []
  const bins: string[] = []
  const errors: string[] = []
  const visit = (p: string, explicit: boolean, depth: number) => {
    let st
    try { st = explicit ? statSync(p) : lstatSync(p) } catch { if (explicit) errors.push(`${p}: not found`); return }
    if (st.isSymbolicLink()) return
    if (st.isDirectory()) {
      if (depth > 16) return
      for (const e of readdirSync(p).sort()) if (e !== ".git") visit(join(p, e), false, depth + 1)
      return
    }
    if (!st.isFile()) return
    if (p.endsWith(".sym")) { syms.push(p); return }
    const ext = extname(p).toLowerCase()
    if (ext === ".dll" || ext === ".exe") {
      if (pdbFor(p) && binaryKind(p) === "pe") bins.push(p)
      else if (explicit) errors.push(`${p}: no matching .pdb next to it`)
      return
    }
    const kind = explicit || NATIVE_EXT.test(p) || (st.mode & 0o111 && !ext) ? binaryKind(p) : null
    if (kind && kind !== "pe") bins.push(p)
    else if (explicit) errors.push(`${p}: not a .sym file or a native binary`)
  }
  for (const p of paths) visit(p, true, 0)
  return { syms, bins, errors }
}

/** --dump-syms, then WATCH_DUMP_SYMS, then dump_syms on PATH */
export function findDumpSyms(flag?: string, env: Record<string, string | undefined> = process.env): string | undefined {
  if (flag) return flag
  if (env.WATCH_DUMP_SYMS) return env.WATCH_DUMP_SYMS
  for (const d of (env.PATH ?? "").split(delimiter)) {
    for (const n of process.platform === "win32" ? ["dump_syms.exe", "dump_syms"] : ["dump_syms"]) {
      const f = join(d, n)
      try { if (d && statSync(f).isFile()) return f } catch { /* */ }
    }
  }
  return undefined
}

type Run = (bin: string, args: string[]) => string
const runTool: Run = (bin, args) => execFileSync(bin, args, { encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] })

/** dump_syms output for a binary: one text per arch for universal Mach-O; uses X.dSYM next to it when present */
export function dumpBinary(bin: string, dumpSyms: string, arch?: string, run: Run = runTool): { arch?: string; text: string }[] {
  const kind = binaryKind(bin)
  if (kind === "pe") {
    try { return [{ text: run(dumpSyms, [bin]) }] } catch { return [{ text: run(dumpSyms, [pdbFor(bin) ?? bin]) }] }
  }
  const dwarf = join(`${bin}.dSYM`, "Contents/Resources/DWARF", basename(bin))
  const input = existsSync(dwarf) ? dwarf : bin
  let arches: (string | undefined)[] = [arch]
  if (!arch && kind === "fat") {
    try {
      const out = run(dumpSyms, ["--list-arch", input]).trim().split("\n")
      const list = (out[out.length - 1] ?? "").split(/[,\s]+/).filter(Boolean)
      if (list.length) arches = list
    } catch { /* single pass with the tool's default */ }
  }
  return arches.map((a) => ({ arch: a, text: run(dumpSyms, [...(a ? ["--arch", a] : []), input]) }))
}

export async function breakpadUpload(paths: string[], c: Cfg & { fetch?: typeof fetch }, o: { dumpSyms?: string; arch?: string; run?: Run }, log: (s: string) => void) {
  const { syms, bins, errors } = collectBreakpad(paths)
  const res = { uploaded: 0, skipped: 0, failed: errors.length }
  for (const e of errors) log(`error: ${e}`)
  const texts: { src: string; text: string }[] = []
  for (const s of syms) texts.push({ src: s, text: readFileSync(s, "utf8") })
  if (bins.length) {
    const ds = findDumpSyms(o.dumpSyms)
    if (!ds) {
      log(`error: ${bins.length} native binaries need mozilla dump_syms (--dump-syms BIN, WATCH_DUMP_SYMS or PATH); skipped`)
      res.failed += bins.length
    } else {
      for (const b of bins) {
        try {
          for (const d of dumpBinary(b, ds, o.arch, o.run)) texts.push({ src: `${b}${d.arch ? ` (${d.arch})` : ""}`, text: d.text })
        } catch (e) {
          const err = e as { stderr?: string; message?: string }
          log(`error: dump_syms ${b}: ${String(err.stderr || err.message || e).trim().split("\n")[0].slice(0, 300)}`)
          res.failed++
        }
      }
    }
  }
  const seen = new Set<string>()
  for (const { src, text } of texts) {
    const m = parseSymModule(text)
    if (!m) { log(`error: skip ${src}: no 'MODULE os arch DEBUGID debug_file' first line`); res.skipped++; continue }
    const key = `${m.debugId}/${m.debugFile}`
    if (seen.has(key)) continue
    seen.add(key)
    const r = await uploadArtifactWithRetry({ ...c, retry: { log } }, { kind: "breakpad", debug_id: m.debugId, name: m.debugFile, code_file: m.codeFile ?? m.debugFile }, text)
    if (r.ok) { res.uploaded++; log(`uploaded ${m.debugFile} ${m.os} ${m.arch} ${m.debugId}`) }
    else { res.failed++; log(`error: upload ${src}: ${r.status} ${r.text.slice(0, 200)}`) }
  }
  return res
}

type Issue = { short_id: string; status: string; level: string; count: number; user_count: number; last_seen: string; title: string; culprit?: string }
const pad = (s: unknown, n: number) => String(s ?? "").padEnd(n).slice(0, n)

function printIssue(i: Record<string, unknown>, log: (s: string) => void) {
  log(`${i.short_id}  ${i.title}`)
  log(`status ${i.status}${i.substatus ? ` (${i.substatus})` : ""}  level ${i.level}  events ${i.count}  users ${i.user_count}`)
  log(`first ${i.first_seen} (${i.first_release ?? "-"})  last ${i.last_seen} (${i.last_release ?? "-"})`)
  if (i.culprit) log(`culprit ${i.culprit}`)
  const ev = i.latest_event as Record<string, unknown> | null
  if (!ev) return
  log(`\nlatest event ${ev.uuid} at ${ev.ts}  env ${ev.environment ?? "-"}  release ${ev.release ?? "-"}`)
  if (ev.message) log(`message: ${ev.message}`)
  const values = (ev.exception as { type?: string; value?: string; stacktrace?: { frames?: Record<string, unknown>[] } }[] | null) ?? []
  for (const v of values) {
    log(`${v.type}: ${v.value ?? ""}`)
    const frames = (v.stacktrace?.frames ?? []).slice().reverse()
    const app = frames.filter((f) => f.in_app !== false)
    for (const f of (app.length ? app : frames).slice(0, 15)) {
      log(`    at ${f.function ?? "?"} (${f.filename ?? f.abs_path ?? "?"}:${f.lineno ?? "?"}:${f.colno ?? "?"})`)
      if (f.context_line) log(`       > ${String(f.context_line).trim()}`)
    }
  }
  const tags = ev.tags as Record<string, string> | null
  if (tags && Object.keys(tags).length) log(`tags ${Object.entries(tags).map(([k, v]) => `${k}=${v}`).join(" ")}`)
}

export async function main(argv: string[], log: (s: string) => void = console.log): Promise<number> {
  const { pos, flags } = parseArgs(argv)
  const [cmd, sub, arg] = pos
  try {
    if (cmd === "sourcemaps" && sub === "inject" && arg) {
      const r = injectDir(arg)
      for (const x of r) log(`${x.changed ? "injected" : "kept"} ${x.debugId} ${x.file}${x.map ? "" : " (no map)"}`)
      log(`${r.length} files`)
      return 0
    }
    if (cmd === "sourcemaps" && sub === "pending") {
      if (flags.flush) {
        const c = cfg(flags, false)
        const r = await flushPending({ url: c.url, token: c.token, project: flags.project ? c.project : undefined, log })
        log(`${r.sent} sent, ${r.left} still pending, ${r.expired} expired`)
        return 0
      }
      const rows = listPending(flags.project ? String(flags.project) : undefined).map(({ dir, ...p }) => ({ ...p, dir }))
      if (flags.json) log(JSON.stringify(rows, null, 2))
      else for (const p of rows) log(`${p.project} ${p.release} queued ${new Date(p.created_at).toISOString()} attempts ${p.attempts}: ${p.last_error}`)
      if (!rows.length && !flags.json) log("nothing pending")
      return 0
    }
    // with a release: one request for it (bundle.ts); without one (debug ids only) or --per-file: one per map
    if (cmd === "sourcemaps" && sub === "upload" && arg && typeof flags.release === "string" && !flags["per-file"]) {
      const c = cfg(flags)
      const { files, skipped, paths } = collectMaps(arg)
      for (const s of skipped) log(`skip ${s}`)
      const budgetMs = Number(process.env.WATCH_BUNDLE_BUDGET_MS) || undefined
      const r = await shipSourceMaps(files, { ...c, release: String(flags.release), log, deleteAfter: !!flags.delete, paths, budgetMs })
      return r.ok || !flags.strict ? 0 : 1
    }
    if (cmd === "sourcemaps" && sub === "upload" && arg) {
      const c = cfg(flags)
      const r = await uploadDir(arg, { ...c, release: flags.release ? String(flags.release) : undefined, deleteAfter: !!flags.delete, log })
      log(`${r.uploaded} uploaded, ${r.skipped} skipped, ${r.failed.length} failed${r.retries ? `, ${r.retries} retries` : ""}`)
      for (const f of r.failed) log(`  failed ${f}`)
      return r.failed.length ? 1 : 0
    }
    if (cmd === "dsym" && sub === "upload" && arg) { log(`${await dsymUpload(arg, cfg(flags), log)} slices uploaded`); return 0 }
    if (cmd === "breakpad" && sub === "upload" && arg) {
      const str = (v: string | true | undefined) => (typeof v === "string" ? v : undefined)
      const r = await breakpadUpload(pos.slice(2), cfg(flags), { dumpSyms: str(flags["dump-syms"]), arch: str(flags.arch) }, log)
      log(`${r.uploaded} uploaded, ${r.skipped} skipped, ${r.failed} failed`)
      return r.failed || !r.uploaded ? 1 : 0
    }
    if (cmd === "proguard" && sub === "upload" && arg) {
      if (!flags.id || flags.id === true) throw new CliError("--id <mapping id> is required")
      const r = await uploadArtifactWithRetry({ ...cfg(flags), retry: { log } }, { kind: "proguard", debug_id: String(flags.id).toLowerCase() }, readFileSync(arg))
      if (!r.ok) throw new CliError(`upload failed: ${r.status} ${r.text.slice(0, 200)}`)
      log(`uploaded ${basename(arg)} as ${flags.id}`)
      return 0
    }
    if (cmd === "issues") {
      const c = cfg(flags)
      const q = new URLSearchParams({ project: c.project, status: String(flags.status ?? "unresolved"), limit: String(flags.limit ?? 50) })
      if (flags.since) q.set("since", String(flags.since))
      if (flags.query) q.set("query", String(flags.query))
      const rows = (await api(c, "GET", `/v1/issues?${q}`)) as Issue[]
      if (flags.json) { log(JSON.stringify(rows, null, 2)); return 0 }
      for (const i of rows) log(`${pad(i.short_id, 14)} ${pad(i.status, 10)} ${pad(i.level, 7)} ${pad(i.count, 6)} ${pad(i.user_count, 5)} ${pad(i.last_seen, 24)} ${i.title}`)
      if (!rows.length) log("no issues")
      return 0
    }
    if (cmd === "issue" && sub) {
      const c = cfg(flags, false)
      const i = (await api(c, "GET", `/v1/issues/${encodeURIComponent(sub)}${c.project ? `?project=${encodeURIComponent(c.project)}` : ""}`)) as Record<string, unknown>
      if (flags.json) log(JSON.stringify(i, null, 2))
      else printIssue(i, log)
      return 0
    }
    if (cmd === "resolve" && sub) {
      const c = cfg(flags, false)
      const resolve = typeof flags["in-release"] === "string" ? { in_release: flags["in-release"] } : flags.next ? { in_next_release: true } : undefined
      const i = (await api(c, "PATCH", `/v1/issues/${encodeURIComponent(sub)}${c.project ? `?project=${encodeURIComponent(c.project)}` : ""}`, { status: "resolved", ...(resolve ? { resolve } : {}) })) as Record<string, unknown>
      log(`${i.short_id} ${i.status}${resolve ? ` ${JSON.stringify(i.resolution)}` : ""}`)
      return 0
    }
    if (cmd === "sql" && sub) {
      const c = cfg(flags)
      const r = await api(c, "POST", "/v1/sql", { project: c.project, query: sub })
      log(JSON.stringify(r, null, 2))
      return 0
    }
    log(USAGE)
    return cmd === "help" || flags.help ? 0 : 2
  } catch (e) {
    log(`error: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
}

const self = (process.argv[1] ?? "").replace(/\\/g, "/")
if (/\/(cli\.(js|ts)|watch)$/.test(self)) main(process.argv.slice(2)).then((code) => process.exit(code))
