import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listFiles, type ResolvedStep, runGate } from "./src/index.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// A remote client (build-run) that queues a job and follows it. On SIGTERM it cancels the job (writes `cancelled`)
// and exits, unless started with `stubborn`. Its helper ignores SIGTERM and keeps the output pipe open: before the
// fix only the shell was killed, and the gate waited on that pipe until the remote job ended.
const CLIENT = `import { writeFileSync } from "node:fs";
const stubborn = process.argv[2] === "stubborn";
const kid = Bun.spawn(["sh", "-c", "trap '' TERM; while :; do sleep 1; done"], { stdout: "inherit", stderr: "inherit" });
writeFileSync("kid.pid", String(kid.pid));
process.on("SIGTERM", () => {
  writeFileSync("cancelled", "job-1");
  if (!stubborn) process.exit(143);
});
console.log("queued job-1");
await Bun.sleep(600_000);
`;

test.skipIf(process.platform === "win32")(
  "gates: a timed-out remote step stops its process group, lets the client cancel, ends bounded",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "kit-gates-timeout-"));
    try {
      mkdirSync(join(root, "a"));
      writeFileSync(join(root, "client.ts"), CLIENT);
      const step: ResolvedStep = {
        id: "mac:test",
        run: "true",
        cwd: "a",
        host: "xcode",
        timeoutSec: 0.3,
        from: "full",
      };
      const gate = (mode: string) =>
        runGate({
          root,
          gate: "full",
          steps: [step],
          files: listFiles(root),
          changed: null,
          useCache: false,
          jobs: 1,
          hosts: [],
          remote: `bun ../client.ts ${mode} {cmd}`,
          remoteWaitSec: 0,
          killGraceSec: 1,
        });
      for (const mode of ["polite", "stubborn"]) {
        rmSync(join(root, "a/cancelled"), { force: true });
        const started = performance.now();
        const { ok, results } = await gate(mode);
        const seconds = (performance.now() - started) / 1000;
        expect([ok, results[0]?.status, results[0]?.via, results[0]?.reason]).toEqual([
          false,
          "failed",
          "remote",
          "timed out after 0.3s",
        ]);
        expect(results[0]?.tail).toContain("queued job-1");
        // timeout + grace + drain, never the remote job's length
        expect(seconds).toBeLessThan(8);
        // SIGTERM reached the client: it cancelled its remote job
        expect(readFileSync(join(root, "a/cancelled"), "utf8")).toBe("job-1");
        // the helper that ignored SIGTERM went with the group's SIGKILL
        const kid = Number(readFileSync(join(root, "a/kid.pid"), "utf8"));
        for (let i = 0; i < 50 && alive(kid); i++) await Bun.sleep(100);
        expect(alive(kid)).toBe(false);
      }
      expect(existsSync(join(root, ".kit/cache/logs/full-mac_test.log"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test("gates: every step sees its own id as KIT_GATE_STEP (per-step tool caches)", async () => {
  const root = mkdtempSync(join(tmpdir(), "kit-gates-step-env-"));
  try {
    const step = (id: string): ResolvedStep => ({
      id,
      run: `printf %s "$KIT_GATE_STEP" > ${id.replace(":", "_")}.out`,
      cwd: "",
      from: "full",
    });
    const { ok } = await runGate({
      root,
      gate: "full",
      steps: [step("unit"), step("e2e:simulator")],
      files: listFiles(root),
      changed: null,
      useCache: false,
      jobs: 2,
      hosts: [],
    });
    expect(ok).toBe(true);
    expect(readFileSync(join(root, "unit.out"), "utf8")).toBe("unit");
    expect(readFileSync(join(root, "e2e_simulator.out"), "utf8")).toBe("e2e:simulator");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
