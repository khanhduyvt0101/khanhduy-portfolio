#!/usr/bin/env bun
/**
 * Records the SDK source of this directory in UPSTREAM.json: one sha256 per verbatim file plus the SDK versions.
 *
 *   bun core/watch/sync.ts            rewrite the record after an intended change to SDK code
 *   bun core/watch/sync.ts --check    list files that differ from the record, exit 5 when any does
 *
 * The kit repository is the source of the SDKs (their server is services/watch), so nothing is copied from
 * another checkout. Change SDK code in the kit, run this, and commit the code and the record together. In a
 * product the copy under kit/core/watch stays pristine: `--check` there shows a local edit.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compareSdk, SDKS, sdkFiles } from "./vendor.ts";

const here = import.meta.dir;
const recordFile = join(here, "UPSTREAM.json");

if (process.argv.includes("--check")) {
  const { compared, mismatches } = compareSdk(here);
  for (const line of mismatches) console.error(`MISMATCH ${line}`);
  console.log(`watch SDK source: ${compared} files recorded, ${mismatches.length} differences`);
  process.exit(mismatches.length ? 5 : 0);
}

const previous = existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, "utf8")) : {};
const sdks: Record<string, string> = {};
for (const sdk of SDKS) {
  const file = join(here, sdk.version.file);
  const found = existsSync(file) ? sdk.version.pattern.exec(readFileSync(file, "utf8"))?.[1] : undefined;
  sdks[sdk.id] = found ?? previous.sdks?.[sdk.id] ?? "unknown";
}
const files = sdkFiles(here);
const before = (previous.files ?? {}) as Record<string, string>;
const changed = Object.keys(files).filter((path) => before[path] !== files[path]);
const removed = Object.keys(before).filter((path) => !(path in files));
const record = {
  source: "this repository: core/watch holds the SDK source, services/watch the server they talk to",
  license: "MIT (third-party notices are kept per SDK)",
  sdks,
  omitted: "SDK unit tests, e2e harnesses, examples, build outputs, the Gradle wrapper",
  files,
};
writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`);
if (Object.keys(before).length) for (const path of changed) console.log(`  ~ ${path}`);
for (const path of removed) console.log(`  - ${path}`);
console.log(
  `watch SDK source: ${Object.keys(files).length} files recorded, ${changed.length} changed, ${removed.length} removed`,
);
