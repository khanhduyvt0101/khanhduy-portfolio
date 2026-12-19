import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnExec } from "./src/report.ts";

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
