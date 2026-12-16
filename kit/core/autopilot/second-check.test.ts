import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { secondCheck } from "./scripts/second-check.ts";

// The tool-less second check (security.md rule 4): only an ok bound to this call's nonce passes; anything else holds.
const dir = mkdtempSync(join(tmpdir(), "second-check-"));
const diff = join(dir, "change.diff");
writeFileSync(diff, "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n");
const argv = ["--diff", diff, "--model", "m-1", "--key-env", "K"];
const env = { K: "key" };
const answer = (make: (nonce: string) => unknown, status = 200): typeof fetch =>
  (async (_url: unknown, init?: RequestInit) => {
    const nonce =
      /DIFF-([0-9a-f]{24})/.exec(String(JSON.parse(String(init?.body)).contents[0].parts[0].text))?.[1] ?? "";
    const text = JSON.stringify(make(nonce));
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status });
  }) as unknown as typeof fetch;

test("ok only with this call's nonce; a hold, a forged nonce, an HTTP error or a thrown call never pass", async () => {
  const run = (f: typeof fetch) => secondCheck(argv, env, f).then((r) => r.code);
  expect(await run(answer((nonce) => ({ nonce, verdict: "ok" })))).toBe(0);
  expect(await run(answer((nonce) => ({ nonce, verdict: "hold", category: "exfiltration" })))).toBe(3);
  expect(await run(answer(() => ({ nonce: "0".repeat(24), verdict: "ok" })))).toBe(1);
  expect(await run(answer((nonce) => ({ nonce, verdict: "ok" }), 500))).toBe(1);
  expect(await run((async () => Promise.reject(new Error("net"))) as unknown as typeof fetch)).toBe(1);
  expect(
    (
      await secondCheck(
        argv,
        {},
        answer((nonce) => ({ nonce, verdict: "ok" })),
      )
    ).code,
  ).toBe(1); // no key
});
