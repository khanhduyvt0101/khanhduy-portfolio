// @kit/watch/vite: Vite (and Rollup) plugin. After the bundle is written it injects a debug id into every
// JS chunk (debug-id snippet + `//# debugId=`), uploads the source maps to {url}/v1/artifacts and
// optionally deletes them from the output. Turns on hidden source maps when the config has none.
import { join } from "node:path"
import { collectMaps, shipSourceMaps } from "./bundle.ts"
import { injectFile, uploadDir } from "./sourcemaps.ts"

export type WatchPluginOptions = {
  project?: string
  /** watch API base, default env WATCH_URL */
  url?: string
  /** CI token (scope ci), default env WATCH_TOKEN; upload is skipped without one */
  token?: string
  release?: string
  /** delete .map files after a successful upload (true) */
  deleteSourcemapsAfterUpload?: boolean
  upload?: boolean
  silent?: boolean
}
type OutputOptions = { dir?: string; file?: string }
type Bundle = Record<string, { type: string; fileName: string; map?: unknown }>

export function watchSourcemaps(o: WatchPluginOptions = {}) {
  const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {}
  const log = (s: string) => { if (!o.silent) console.log(`[watch] ${s}`) }
  return {
    name: "watch-sourcemaps",
    apply: "build" as const,
    enforce: "post" as const,
    config(c: { build?: { sourcemap?: unknown } }) {
      if (!c.build?.sourcemap) return { build: { sourcemap: "hidden" as const } }
    },
    // Vite 6+ environments: frameworks set per-environment build options (Astro 7 pins the client build to
    // `sourcemap: false` unless the user set one), which the top-level default above does not override.
    configEnvironment(_name: string, c: { build?: { sourcemap?: unknown } }) {
      if (!c.build?.sourcemap) return { build: { sourcemap: "hidden" as const } }
    },
    async writeBundle(out: OutputOptions, bundle: Bundle) {
      const dir = out.dir ?? (out.file ? out.file.replace(/[/\\][^/\\]*$/, "") : undefined)
      if (!dir) return
      const maps: string[] = []
      for (const f of Object.values(bundle)) {
        if (f.type !== "chunk" || !/\.(m?js|cjs)$/.test(f.fileName)) continue
        try {
          const r = injectFile(join(dir, f.fileName))
          if (r.map) maps.push(r.map)
        } catch (e) { log(`inject failed for ${f.fileName}: ${e}`) }
      }
      const url = o.url ?? env.WATCH_URL
      const token = o.token ?? env.WATCH_TOKEN
      const project = o.project ?? env.WATCH_PROJECT
      if (o.upload === false || !maps.length) return
      if (!url || !token || !project) { log("no url/token/project: source maps injected, not uploaded"); return }
      if (o.release) {
        // one request for the release, queued (never fails the build) when Watch cannot take it now (bundle.ts)
        const c = collectMaps(dir, maps)
        await shipSourceMaps(c.files, { url, token, project, release: o.release, log, deleteAfter: o.deleteSourcemapsAfterUpload, paths: c.paths })
        return
      }
      const r = await uploadDir(dir, { url, token, project, release: o.release, maps, deleteAfter: o.deleteSourcemapsAfterUpload, log: o.silent ? undefined : log })
      log(`source maps: ${r.uploaded} uploaded, ${r.skipped} skipped, ${r.failed.length} failed`)
      for (const f of r.failed) log(`  ${f}`)
    },
  }
}
export default watchSourcemaps
