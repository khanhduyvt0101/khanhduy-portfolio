import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servedId, workersResult } from "./release-workers-cli.ts";
import { judge } from "./src/release-result.ts";

describe("release-workers: a Worker product's deploy command under the release contract", () => {
  test("served id: the 100% version, or the split during a canary", () => {
    expect(servedId([{ id: "v2", percentage: 100 }])).toBe("v2");
    expect(
      servedId([
        { id: "v1", percentage: 90 },
        { id: "v2", percentage: 10 },
      ]),
    ).toBe("v1@90+v2@10");
    expect(servedId([])).toBeNull();
  });

  const verdict = (
    code: number | null,
    before: Record<string, string | null>,
    after: Record<string, string | null>,
  ) => {
    const { exit, result } = workersResult(code, before, after, 1);
    return [exit, result.state, judge(exit, result).outcome];
  };
  test("exit table: live, noop, restored, unchanged and the partial second-target failure", () => {
    expect(verdict(0, { api: "a1", web: "w1" }, { api: "a2", web: "w2" })).toEqual([0, "live", "released"]);
    expect(verdict(0, { api: "a1" }, { api: "a1" })).toEqual([0, "noop", "noop"]);
    // the rollout sent every Worker back
    expect(verdict(5, { api: "a1", web: "w1" }, { api: "a1", web: "w1" })).toEqual([5, "restored", "rolled_back"]);
    // a build or upload failed before any switch
    expect(verdict(1, { api: "a1", web: "w1" }, { api: "a1", web: "w1" })).toEqual([4, "unchanged", "unchanged"]);
    // the second Worker failed after the first was promoted: partial = hold (Kit never rolls back on top)
    expect(verdict(1, { api: "a1", web: "w1" }, { api: "a2", web: "w1" })).toEqual([1, "live", "unknown"]);
    expect(verdict(5, { api: "a1", web: "w1" }, { api: "a2", web: "w1" })).toEqual([1, "live", "unknown"]);
    // no evidence of what is live: held even when the command says 0
    expect(verdict(0, { api: "a1" }, { api: null })).toEqual([0, "live", "unknown"]);
    expect(verdict(null, { api: "a1" }, { api: "a1" })).toEqual([4, "unchanged", "unchanged"]);
  });

  test("CLI: reads each Worker before and after the command and writes $KIT_RESULT", () => {
    const dir = mkdtempSync(join(tmpdir(), "relworkers-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      // fake `bunx wrangler deployments status --name <w> --json`: the served version is in <dir>/<w>
      writeFileSync(
        join(bin, "bunx"),
        `#!/bin/sh\nshift; w=$4\nprintf '{"versions":[{"version_id":"%s","percentage":100}]}' "$(cat ${dir}/$w)"\n`,
      );
      chmodSync(join(bin, "bunx"), 0o755);
      writeFileSync(join(dir, "api"), "a1");
      writeFileSync(join(dir, "web"), "w1");
      const result = join(dir, "result.json");
      // the deploy promotes api, then fails on web: partial
      const r = Bun.spawnSync(
        [
          "bun",
          join(import.meta.dir, "release-workers-cli.ts"),
          "--worker",
          `api@${dir}`,
          "--worker",
          `web@${dir}`,
          "--",
          "sh",
          "-c",
          `echo a2 > ${dir}/api; exit 1`,
        ],
        { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, KIT_RESULT: result } },
      );
      const out = JSON.parse(readFileSync(result, "utf8"));
      expect([r.exitCode, out.state, out.targets]).toEqual([
        1,
        "live",
        [
          { id: "api", previous: "a1", current: "a2", rollback: "pointer" },
          { id: "web", previous: "w1", current: "w1", rollback: "pointer" },
        ],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
