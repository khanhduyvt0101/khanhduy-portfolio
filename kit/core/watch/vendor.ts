/**
 * The SDK source kept verbatim under core/watch, shared by sync.ts (record) and test/verify-vendored.ts (compare).
 * This repository is the source of the SDKs; their server is services/watch. UPSTREAM.json records a sha256 per
 * file so that an unintended edit (a formatter, a stray fix in a product copy) is caught without any other checkout.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type Sdk = { id: string; version: { file: string; pattern: RegExp }; paths: string[] };

/** Paths are relative to core/watch; directories are recorded recursively. */
export const SDKS: Sdk[] = [
  {
    id: "js",
    version: { file: "js/src/core/version.ts", pattern: /VERSION\s*=\s*"([^"]+)"/ },
    paths: ["js/src", "js/types", "js/README.upstream.md", "js/THIRD_PARTY_NOTICES.md"],
  },
  {
    id: "swift",
    version: { file: "swift/Sources/Watch/Watch.swift", pattern: /static let version\s*=\s*"([^"]+)"/ },
    paths: [
      "swift/Sources/Watch",
      "swift/Package.resolved",
      "swift/README.upstream.md",
      "swift/THIRD_PARTY_NOTICES.md",
    ],
  },
  {
    id: "kotlin",
    version: {
      file: "kotlin/watch-android/src/main/kotlin/kit/watch/Client.kt",
      pattern: /SDK_VERSION\s*=\s*"([^"]+)"/,
    },
    paths: [
      "kotlin/watch-android",
      "kotlin/watch-android-ndk",
      "kotlin/README.upstream.md",
      "kotlin/THIRD_PARTY_NOTICES.md",
    ],
  },
  {
    id: "python",
    version: { file: "python/watch/_client.py", pattern: /^VERSION\s*=\s*"([^"]+)"/m },
    paths: ["python/watch", "python/README.upstream.md", "python/THIRD_PARTY_NOTICES.md"],
  },
];

/** Build outputs and caches that may sit beside the source on a developer machine. */
const SKIP = /(^|\/)(__pycache__|build|\.cxx|\.gradle|\.DS_Store)(\/|$)/;

export const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

export function walk(root: string, dir = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(root, dir)).sort()) {
    const rel = dir ? `${dir}/${name}` : name;
    if (SKIP.test(rel)) continue;
    if (statSync(join(root, rel)).isDirectory()) out.push(...walk(root, rel));
    else out.push(rel);
  }
  return out;
}

/** sha256 of every recorded SDK file, keyed by its path relative to core/watch. */
export function sdkFiles(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const path of SDKS.flatMap((sdk) => sdk.paths)) {
    const full = join(root, path);
    if (!existsSync(full)) continue;
    if (!statSync(full).isDirectory()) files[path] = hash(full);
    else for (const rel of walk(full)) files[`${path}/${rel}`] = hash(join(full, rel));
  }
  return files;
}

/** Differences between the files on disk and the record in UPSTREAM.json; empty when identical. */
export function compareSdk(root: string): { compared: number; mismatches: string[] } {
  const record = JSON.parse(readFileSync(join(root, "UPSTREAM.json"), "utf8")) as { files?: Record<string, string> };
  const recorded = record.files ?? {};
  const actual = sdkFiles(root);
  const mismatches: string[] = [];
  for (const [path, sum] of Object.entries(recorded)) {
    if (!(path in actual)) mismatches.push(`core/watch/${path}: recorded but missing`);
    else if (actual[path] !== sum) mismatches.push(`core/watch/${path}: differs from the record`);
  }
  for (const path of Object.keys(actual))
    if (!(path in recorded)) mismatches.push(`core/watch/${path}: not in the record`);
  if (!Object.keys(recorded).length) mismatches.push("core/watch/UPSTREAM.json: no files recorded");
  return { compared: Object.keys(recorded).length, mismatches };
}
