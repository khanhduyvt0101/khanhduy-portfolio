import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourceVersion } from "./src/index.ts";

const savedPath = process.env.PATH;
const dirs: string[] = [];
afterEach(() => {
  process.env.PATH = savedPath;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fake `bunx` on PATH answering `versions list` and `versions view <id>` with these versions. */
function fakeWrangler(versions: { id: string; number: number; trigger: string; etag: string }[]) {
  const dir = mkdtempSync(join(tmpdir(), "kit-source-version-"));
  dirs.push(dir);
  const list = versions.map((v) => ({
    id: v.id,
    number: v.number,
    annotations: { "workers/triggered_by": v.trigger },
  }));
  writeFileSync(join(dir, "list.json"), JSON.stringify(list));
  for (const v of versions)
    writeFileSync(join(dir, `${v.id}.json`), JSON.stringify({ resources: { script: { etag: v.etag } } }));
  writeFileSync(
    join(dir, "bunx"),
    `#!/bin/sh\nif [ "$3" = list ]; then cat "${dir}/list.json"; else cat "${dir}/$4.json"; fi\n`,
  );
  chmodSync(join(dir, "bunx"), 0o755);
  process.env.PATH = `${dir}:${savedPath}`;
}

const worker = { cwd: ".", name: "demo-site" };

test("a version made by secret writes maps to the uploaded version it runs, only with the same script", () => {
  fakeWrangler([
    { id: "v1", number: 1, trigger: "version_upload", etag: "a" },
    { id: "v2", number: 2, trigger: "version_upload", etag: "b" },
    { id: "v3", number: 3, trigger: "secret", etag: "b" },
    { id: "v4", number: 4, trigger: "secret", etag: "b" },
    { id: "v5", number: 5, trigger: "secret", etag: "c" },
  ]);
  expect(sourceVersion({ dryRun: false }, worker, "v4")).toBe("v2");
  expect(sourceVersion({ dryRun: false }, worker, "v2")).toBe("v2");
  expect(() => sourceVersion({ dryRun: false }, worker, "v5")).toThrow("script differs from its source v2");
});
