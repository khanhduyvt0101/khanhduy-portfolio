// dSYM uploads (shared by `watch dsym upload` and `watch-rn upload-dsym`): one artifact per (UUID, arch) slice,
// POST /v1/artifacts?kind=dsym&debug_id=<uuid>&name=<binary>&arch=<arch>. Needs Xcode's dwarfdump + lipo (macOS).
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { uploadArtifactWithRetry } from "./sourcemaps.js"

export type DsymTarget = { url: string; token: string; project: string }
/** runs a tool and returns stdout (injectable for tests) */
export type DsymRun = (cmd: string, args: string[]) => string
const runTool: DsymRun = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 << 20 })

/** dwarfdump --uuid output → [{uuid, arch, file}] */
export function parseDwarfdump(out: string) {
  const res: { uuid: string; arch: string; file: string }[] = []
  for (const line of out.split("\n")) {
    const m = line.match(/^UUID: ([0-9A-Fa-f-]{36}) \(([^)]+)\) (.+)$/)
    if (m) res.push({ uuid: m[1].toLowerCase(), arch: m[2], file: m[3].trim() })
  }
  return res
}

/** every *.dSYM bundle under dir (not descending into dSYMs, dot dirs or node_modules) */
export function findDsyms(dir: string, depth = 6): string[] {
  const out: string[] = []
  let ents: string[] = []
  try { ents = readdirSync(dir) } catch { return out }
  for (const e of ents.sort()) {
    const p = join(dir, e)
    try { if (!statSync(p).isDirectory()) continue } catch { continue }
    if (e.endsWith(".dSYM")) out.push(p)
    else if (depth > 0 && !e.startsWith(".") && e !== "node_modules") out.push(...findDsyms(p, depth - 1))
  }
  return out
}

/** Upload a .dSYM or every .dSYM under a folder; returns the number of slices uploaded. Throws on the first failure. */
export async function dsymUpload(path: string, c: DsymTarget, log: (s: string) => void, run: DsymRun = runTool): Promise<number> {
  const dsyms = path.replace(/\/+$/, "").endsWith(".dSYM") ? [path] : findDsyms(path)
  if (!dsyms.length) throw new Error(`no .dSYM found in ${path}`)
  let n = 0
  for (const d of dsyms) {
    const dwarf = join(d, "Contents/Resources/DWARF")
    if (!existsSync(dwarf)) { log(`skip ${d}: no DWARF folder`); continue }
    for (const f of readdirSync(dwarf)) {
      const file = join(dwarf, f)
      const uuids = parseDwarfdump(run("dwarfdump", ["--uuid", file]))
      for (const u of uuids) {
        let data: Buffer = readFileSync(file)
        let tmp: string | undefined
        try {
          if (uuids.length > 1) {
            // one slice per (UUID, arch)
            tmp = mkdtempSync(join(tmpdir(), "watch-dsym-"))
            const out = join(tmp, f)
            run("lipo", [file, "-thin", u.arch, "-output", out])
            data = readFileSync(out)
          }
          const r = await uploadArtifactWithRetry({ ...c, retry: { log } }, { kind: "dsym", debug_id: u.uuid, name: f, arch: u.arch }, data)
          if (!r.ok) throw new Error(`upload ${f} ${u.arch}: ${r.status} ${r.text.slice(0, 200)}`)
          log(`uploaded ${f} ${u.arch} ${u.uuid}`)
          n++
        } finally { if (tmp) rmSync(tmp, { recursive: true, force: true }) }
      }
    }
  }
  return n
}
