/**
 * Release step "source maps": the one place this pack sends build artefacts to the error service, so production
 * stack traces show source lines. Uses the upload call vendored with the SDK (kit/core/watch/js).
 * Configuration comes from the environment of whoever deploys: WATCH_URL (API base) and WATCH_TOKEN (a token that
 * may upload artefacts). A real release without them stops before anything is built (`sourceMapTarget`).
 *
 * Three steps, so the upload is off the release's critical path:
 *   `collectSourceMaps`: injects the debug ids into the built bundles (must happen before the Worker upload, the
 *     bundles change) and reads every map into memory (the deploy may then delete public maps from static assets).
 *   `uploadSourceMaps`: sends them several at a time, each retried with backoff on a network error, 408, 429 or 5xx.
 *     It never throws: a map that still fails is reported, the release goes on (the stack of an error of this
 *     release stays minified until the map is uploaded again: `watch sourcemaps upload` with the release id).
 *   `reportReleaseWarning`: a failed upload becomes a warning of the release in the product's watch project.
 */
import { product } from "@khanhduy-portfolio/util/product";
import { existsSync, readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { captureMessage, close, init } from "@kit/watch/node";
import { injectDir, normalizeDebugId, uploadArtifact, walk } from "@kit/watch/sourcemaps";

export interface SourceMapTarget {
  url: string;
  token: string;
}

export interface SourceMapFile {
  /** `~/<path in the build directory>`: the name a map is found by when it has no debug id. */
  name: string;
  debugId?: string;
  text: string;
}

export interface UploadResult {
  uploaded: number;
  /** Maps that failed after every attempt: `<name>: <status> <answer>`. */
  failed: string[];
  /** Attempts beyond the first, over all maps. */
  retries: number;
  ms: number;
}

/**
 * Where maps go, or null when none is uploaded: a dry run, or the production WATCH_KEY is empty (telemetry off, so
 * no error ever reaches watch and a map has nowhere to go). A real release with telemetry on and no WATCH_URL or
 * WATCH_TOKEN stops at once: production stack traces would be unreadable.
 */
export function sourceMapTarget(dryRun: boolean, telemetryOn: boolean): SourceMapTarget | null {
  if (!telemetryOn) {
    console.log("  source maps: skipped, WATCH_KEY is empty in the production vars (telemetry off)");
    return null;
  }
  if (dryRun) return null;
  const url = process.env.WATCH_URL;
  const token = process.env.WATCH_TOKEN;
  if (!url || !token) {
    console.error(
      "Source map upload needs WATCH_URL and WATCH_TOKEN in the deploy environment. Without them production stack\n" +
        "traces are unreadable, so the release stops here. Set both on the deploy machine and retry.",
    );
    process.exit(1);
  }
  return { url, token };
}

/**
 * Injects debug ids into the bundles of `dirs` and reads every map. A missing directory is a build bug: exit 1. A
 * directory without any map is listed in `empty` (its errors will stay minified: the build lost its maps).
 */
export function collectSourceMaps(dirs: string[]): { files: SourceMapFile[]; empty: string[] } {
  const files: SourceMapFile[] = [];
  const empty: string[] = [];
  for (const dir of dirs) {
    const before = files.length;
    if (!existsSync(dir)) {
      console.error(`Source maps: ${dir} does not exist (was the build step skipped?).`);
      process.exit(1);
    }
    injectDir(dir);
    for (const path of walk(dir, (p) => p.endsWith(".map"))) {
      const text = readFileSync(path, "utf8");
      let debugId: string | undefined;
      try {
        const map = JSON.parse(text) as { debug_id?: string; debugId?: string };
        debugId = normalizeDebugId(map.debug_id ?? map.debugId);
      } catch {
        continue; // not a JSON map: no frame can use it
      }
      files.push({ name: `~/${relative(dir, path).split(sep).join("/")}`, debugId, text });
    }
    if (files.length === before) empty.push(dir);
  }
  return { files, empty };
}

/** A failure worth asking again: no answer (reset, timeout, DNS), timeout, rate limit or a server error. */
const retryable = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500;

export interface UploadOptions {
  /** Maps in flight at once (default 8). */
  concurrency?: number;
  /** Pauses before attempts 2, 3, ... (default 0.5, 1, 2, 4 s; a random 0-50% is added to each). */
  delaysMs?: number[];
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

/** Uploads `files` for `release`, several at a time with retries. Never throws; failures are in the result. */
export async function uploadSourceMaps(
  files: SourceMapFile[],
  release: string,
  target: SourceMapTarget,
  options: UploadOptions = {},
): Promise<UploadResult> {
  const started = Date.now();
  const delays = options.delaysMs ?? [500, 1_000, 2_000, 4_000];
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? ((line: string) => console.log(line));
  const result: UploadResult = { uploaded: 0, failed: [], retries: 0, ms: 0 };
  const queue = [...files];
  const one = async (file: SourceMapFile) => {
    const params: Record<string, string> = file.debugId
      ? { kind: "sourcemap", debug_id: file.debugId, release, name: file.name }
      : { kind: "sourcemap", release, name: file.name };
    for (let attempt = 0; ; attempt++) {
      const answer = await uploadArtifact(
        { url: target.url, token: target.token, project: product.id, fetch: options.fetch },
        params,
        file.text,
      ).catch((error: unknown) => ({ ok: false, status: 0, text: String(error) }));
      if (answer.ok) return void result.uploaded++;
      const delay = delays[attempt];
      if (delay === undefined || !retryable(answer.status)) {
        result.failed.push(`${file.name}: ${answer.status} ${answer.text.slice(0, 200)}`);
        return;
      }
      result.retries++;
      log(`  source map ${file.name}: ${answer.status || answer.text.slice(0, 80)}, retry in ${delay} ms`);
      await sleep(delay + Math.floor(Math.random() * delay * 0.5));
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(options.concurrency ?? 8, files.length)) }, async () => {
      for (let file = queue.shift(); file; file = queue.shift()) await one(file);
    }),
  );
  result.ms = Date.now() - started;
  return result;
}

/**
 * Records a problem of a release that did not stop it (failed source maps) as a warning in the product's watch
 * project, tagged with the release, so it shows next to the release's errors. Production ingest key and host
 * (the production vars); nothing is sent without them. Never throws.
 */
export async function reportReleaseWarning(
  vars: { WATCH_KEY?: unknown; WATCH_HOST?: unknown } | undefined,
  release: string,
  message: string,
  extra: Record<string, unknown>,
): Promise<boolean> {
  const key = String(vars?.WATCH_KEY ?? "");
  const host = String(vars?.WATCH_HOST ?? "");
  if (!key || !host) return false;
  try {
    init({ key, host, release, environment: "production", service: "deploy", captureUnhandled: false });
    const id = captureMessage(message, {
      level: "warning",
      fingerprint: ["release-warning", release, String(extra.step ?? "")],
      tags: { product: product.id, release_step: String(extra.step ?? "") },
      extra,
    });
    return Boolean(id) && (await close(5_000));
  } catch {
    return false; // the warning is also in the deploy log and the output: nothing else is lost
  }
}
