// Stack trace parsing. Ported from getsentry/sentry-javascript (MIT, Copyright (c) 2012 Functional Software, Inc.
// dba Sentry), packages/core/src/utils/stacktrace.ts, node-stack-trace.ts and packages/browser/src/stack-parsers.ts,
// which derive from TraceKit (MIT, Copyright (c) 2013 Onur Can Cakmak and all TraceKit contributors).
export type Frame = {
  filename?: string; abs_path?: string; function?: string; module?: string; lineno?: number; colno?: number
  in_app?: boolean; debug_id?: string; context_line?: string; pre_context?: string[]; post_context?: string[]
  platform?: string
}
export type LineParser = [priority: number, parse: (line: string) => Frame | undefined]
export type StackParser = (stack: string, skipFirstLines?: number, framesToPop?: number) => Frame[]

export const UNKNOWN = "?"
const LIMIT = 50
const WEBPACK_ERROR = /\(error: (.*)\)/
const STRIP = /captureMessage|captureException|watchCapture/

const frame = (filename: string, func: string, lineno?: number, colno?: number): Frame => {
  const f: Frame = { filename, function: func === "<anonymous>" ? UNKNOWN : func, in_app: true }
  if (lineno !== undefined) f.lineno = lineno
  if (colno !== undefined) f.colno = colno
  // browser extensions are never app code
  if (/^(chrome|moz|safari(-web)?)-extension:/.test(filename)) f.in_app = false
  return f
}

const safariExt = (func: string, filename: string): [string, string] => {
  const ext = func.includes("safari-extension")
  const web = func.includes("safari-web-extension")
  return ext || web
    ? [func.includes("@") ? func.split("@")[0] : UNKNOWN, ext ? `safari-extension:${filename}` : `safari-web-extension:${filename}`]
    : [func, filename]
}

const chromeNoFn = /^\s*at (\S+?)(?::(\d+))(?::(\d+))\s*$/i
const chromeRe = /^\s*at (?:(.+?\)(?: \[.+\])?|.*?) ?\((?![^(]*\) )(?:address at )?)?(?:async )?((?:<anonymous>|[-a-z]+:|.*bundle|\/)?.*?)(?::(\d+))?(?::(\d+))?\)?\s*$/i
const chromeEval = /\((\S*)(?::(\d+))(?::(\d+))\)/
const chromeDataUri = /at (.+?) ?\(data:(.+?),/

export const chrome: LineParser = [30, (line) => {
  const d = line.match(chromeDataUri)
  if (d) return { filename: `<data:${d[2]}>`, function: d[1] }
  const nf = chromeNoFn.exec(line)
  if (nf) return frame(nf[1], UNKNOWN, +nf[2], +nf[3])
  const p = chromeRe.exec(line)
  if (!p) return
  if (p[2]?.indexOf("eval") === 0) {
    const s = chromeEval.exec(p[2])
    if (s) { p[2] = s[1]; p[3] = s[2]; p[4] = s[3] }
  }
  const [func, filename] = safariExt((p[1] || UNKNOWN).replace(/^async /, ""), p[2])
  return frame(filename, func, p[3] ? +p[3] : undefined, p[4] ? +p[4] : undefined)
}]

const geckoRe = /^\s*(.*?)(?:\(([^()]*)\))?(?:^|@)?((?:[-a-z]+)?:\/.*?|\[native code\]|[^@]*(?:bundle|\d+\.js)|\/[\w\-. /=]+)(?::(\d+))?(?::(\d+))?\s*$/i
const geckoEval = /(\S+) line (\d+)(?: > eval line \d+)* > eval/i

// Firefox and Safari/JavaScriptCore (`fn@url:line:col`, `global code@…`, `[native code]`)
export const gecko: LineParser = [50, (line) => {
  const p = geckoRe.exec(line)
  if (!p) return
  if (p[3] && p[3].includes(" > eval")) {
    const s = geckoEval.exec(p[3])
    if (s) { p[1] = p[1] || "eval"; p[3] = s[1]; p[4] = s[2]; p[5] = "" }
  }
  const [func, filename] = safariExt(p[1] || UNKNOWN, p[3])
  const f = frame(filename, func, p[4] ? +p[4] : undefined, p[5] ? +p[5] : undefined)
  if (filename === "[native code]") f.in_app = false
  return f
}]

export function filenameIsInApp(filename: string, isNative = false): boolean {
  const internal = isNative || (filename && !filename.startsWith("/") && !/^[A-Z]:/.test(filename) && !filename.startsWith(".") &&
    !/^[a-zA-Z]([a-zA-Z0-9.\-+])*:\/\//.test(filename))
  return !internal && filename !== undefined && !filename.includes("node_modules/")
}

export const normalizePath = (p?: string) => p && p.replace(/^file:\/\//, "").replace(/^\/([A-Z]:\/)/, "$1")

const NODE_FULL = /at (?:async )?(?:(?=.*\)\s*$)(.+?)\s+\()?(?:(.+):(\d+):(\d+)?|([^)]+))\)?/
const NODE_DATA = /at (?:async )?(.+?) \(data:(.*?),/
const int = (s?: string) => parseInt(s || "", 10) || undefined

// V8 server stacks (Node, Bun prints V8-style too, workerd)
export const node: LineParser = [90, (line) => {
  const d = line.match(NODE_DATA)
  if (d) return { filename: `<data:${d[2]}>`, function: d[1] }
  const m = line.match(NODE_FULL)
  if (!m) return
  let fn: string | undefined
  let obj: string | undefined
  let method: string | undefined
  if (m[1]) {
    fn = m[1]
    let i = fn.lastIndexOf(".")
    if (fn[i - 1] === ".") i--
    if (i > 0) {
      obj = fn.slice(0, i)
      method = fn.slice(i + 1)
      const e = obj.indexOf(".Module")
      if (e > 0) { fn = fn.slice(e + 1); obj = obj.slice(0, e) }
    }
  }
  if (method === "<anonymous>") fn = undefined
  if (fn === undefined) fn = method && method !== "<anonymous>" && obj ? `${obj}.${method}` : (method && method !== "<anonymous>" ? method : UNKNOWN)
  let filename = normalizePath(m[2])
  const native = m[5] === "native"
  if (!filename && m[5] && !native) filename = m[5]
  let decoded = filename
  try { if (filename) decoded = decodeURI(filename) } catch { /* keep raw */ }
  return { filename: decoded, function: fn, lineno: int(m[3]), colno: int(m[4]), in_app: filenameIsInApp(filename || "", native) }
}]

export function createStackParser(...parsers: LineParser[]): StackParser {
  const sorted = [...parsers].sort((a, b) => a[0] - b[0]).map((p) => p[1])
  return (stack, skip = 0, pop = 0) => {
    const frames: Frame[] = []
    const lines = stack.split("\n")
    for (let i = skip; i < lines.length; i++) {
      let line = lines[i]
      if (line.length > 1024) line = line.slice(0, 1024)
      const clean = WEBPACK_ERROR.test(line) ? line.replace(WEBPACK_ERROR, "$1") : line
      if (clean.includes("Error: ")) continue
      for (const p of sorted) {
        const f = p(clean)
        if (f) { frames.push(f); break }
      }
      if (frames.length >= LIMIT + pop) break
    }
    return stripAndReverse(frames.slice(pop))
  }
}

function stripAndReverse(stack: Frame[]): Frame[] {
  if (!stack.length) return []
  const s = stack.slice().reverse() // oldest first, crashing frame last
  const last = () => s[s.length - 1]
  if (STRIP.test(last()?.function || "")) { s.pop(); if (STRIP.test(last()?.function || "")) s.pop() }
  return s.slice(-LIMIT).map((f) => ({ ...f, filename: f.filename || last()?.filename, function: f.function || UNKNOWN }))
}

export const browserParser = createStackParser(chrome, gecko)
// Bun/JSC can still emit `fn@file:line:col` lines, so gecko is the fallback after the V8 parser
export const serverParser = createStackParser(node, [100, gecko[1]])
