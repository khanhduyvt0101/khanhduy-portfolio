// release-hooks.ts: the host's release hooks run after a release with its facts and never fail it.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseHooks, runReleaseHooks } from "./src/release-hooks.ts";
import { realExec } from "./src/util.ts";

const dir = mkdtempSync(join(tmpdir(), "kit-hooks-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("each executable hook runs in name order with product, commit and release; a failing one is reported", async () => {
  const out = join(dir, "out.txt");
  const hook = (name: string, body: string, mode = 0o755) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), mode);
  };
  hook("20-second", `echo "2 $1 $2 $3 $KIT_RELEASE_PRODUCT $KIT_RELEASE_VERSION" >> ${out}`);
  hook("10-first", `echo "1 $1 $KIT_RELEASE_COMMIT" >> ${out}`);
  hook("30-broken", "echo boom >&2; exit 4");
  hook("README", "not a hook", 0o644);
  hook(".hidden", `echo hidden >> ${out}`);
  expect(releaseHooks(dir).map((f) => f.split("/").pop())).toEqual(["10-first", "20-second", "30-broken"]);
  const res = await runReleaseHooks(
    realExec,
    { product: "acme", commit: "abc123", release: "v1" },
    { KIT_RELEASE_HOOKS_DIR: dir },
  );
  expect(readFileSync(out, "utf8")).toBe("1 acme abc123\n2 acme abc123 v1 acme v1\n");
  expect(res.map((r) => r.code)).toEqual([0, 0, 4]);
  expect(res[2]?.detail).toBe("boom");
});

test("no hooks dir, or a test run without one named: nothing runs", async () => {
  expect(
    await runReleaseHooks(
      realExec,
      { product: "acme", commit: "c", release: "r" },
      { KIT_RELEASE_HOOKS_DIR: join(dir, "none") },
    ),
  ).toEqual([]);
  expect(await runReleaseHooks(realExec, { product: "acme", commit: "c", release: "r" }, {})).toEqual([]);
});
