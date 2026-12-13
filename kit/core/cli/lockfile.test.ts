import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockfileDrift } from "./src/lockfile.ts";

test("lockfile drift: only bun's own 'lockfile had changes' verdict counts", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-lockfile-"));
  try {
    const calls: string[] = [];
    const say = (code: number | null, out: string) => (cwd: string) => {
      calls.push(cwd);
      return { code, out };
    };
    // no bun.lock: nothing to compare, bun is not even asked
    writeFileSync(join(dir, "package.json"), "{}");
    expect(lockfileDrift(dir, say(1, "error: lockfile had changes, but lockfile is frozen"))).toBeNull();
    expect(calls).toEqual([]);
    writeFileSync(join(dir, "bun.lock"), "{}");
    expect(lockfileDrift(dir, say(0, ""))).toBeNull();
    expect(lockfileDrift(dir, say(1, "error: lockfile had changes, but lockfile is frozen"))).toContain(
      "bun.lock does not match package.json",
    );
    // a registry outage or a timeout is not a drift
    expect(lockfileDrift(dir, say(1, "error: ConnectionRefused downloading package manifest"))).toBeNull();
    expect(lockfileDrift(dir, say(null, ""))).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
