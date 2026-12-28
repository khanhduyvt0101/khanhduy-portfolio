import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliver, spawnExec } from "./src/report.ts";

test.skipIf(process.platform === "win32")(
  "a run sink past its timeout fails and its surviving child cannot deliver later",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-sink-"));
    const marker = join(dir, "sent");
    const r = await spawnExec(["/bin/sh", "-c", `trap '' TERM; (sleep 5; touch ${marker}) & sleep 30`], {
      timeoutS: 1,
    });
    expect(r.code).toBe(124);
    await Bun.sleep(4500);
    expect(existsSync(marker)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  },
  20_000,
);

test.skipIf(process.platform === "win32")("a run sink gets the text on stdin and its exit code back", async () => {
  expect((await spawnExec(["/bin/sh", "-c", 'test "$(cat)" = hi'], { stdin: "hi" })).code).toBe(0);
  expect((await spawnExec(["/bin/sh", "-c", "exit 3"])).code).toBe(3);
});

test.skipIf(process.platform === "win32")(
  "a malformed command reports its exit code; a quoted path delivers",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-sink-"));
    try {
      const script = join(dir, "report sink");
      writeFileSync(script, '#!/bin/sh\ntest "$(cat)" = hi\n', { mode: 0o700 });
      const row = { product: "fixture", job: "alert", severity: "warn", text: "hi" };
      const failures: (number | null)[] = [];
      const send = (run: string) =>
        deliver({ report: { sinks: [{ type: "command", run }] } }, row, {
          onCommandFailure: (code: number | null) => failures.push(code),
        });
      expect(await send(script)).toBe(false);
      expect(failures).toEqual([127]);
      expect(await send(`"${script}"`)).toBe(true);
      expect(failures).toEqual([127]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
