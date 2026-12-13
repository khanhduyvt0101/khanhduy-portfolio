// A pinned canary probe answered by the OLD version (the split has not reached that location yet) is asked again,
// bounded; a real failure of the new version still rolls back at once. Reason 1 of testing.md rule 2: a failed
// canary rolls a good release back.
import { expect, test } from "bun:test";
import { checkHealth, type RolloutDriver, rollout, type Split } from "./src/index.ts";

type Answer = { version: string; ok?: boolean; status?: number };

/** Fake host: v1 live, v2 uploaded; the health URL answers from a script of answers, one per pinned probe. */
function host(observeAnswers: Answer[]) {
  const splits: Split[][] = [];
  const probes: { at: number; pin: string | null }[] = [];
  let clock = 0;
  let canary = false;
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    const pin = new Headers(init?.headers).get("cloudflare-workers-version-overrides");
    probes.push({ at: clock, pin });
    // The first pinned probe (the wait for health) is answered by v2; the observation reads the script.
    const answer = canary ? (observeAnswers.shift() ?? { version: "v2" }) : { version: "v2" };
    canary = true;
    return Response.json({ ok: answer.ok ?? true, version: answer.version }, { status: answer.status ?? 200 });
  }) as unknown as typeof globalThis.fetch;
  const driver: RolloutDriver = {
    current: () => "v1",
    upload: () => "v2",
    split: (parts) => {
      splits.push(parts);
      return true;
    },
  };
  const options = {
    name: "demo-api",
    release: "abc123",
    driver,
    health: (version?: string) =>
      checkHealth("https://api.example.test/healthz", { version, worker: "demo-api", fetch }),
    observeMs: 15_000,
    pollMs: 15_000,
    waitMs: 4_000,
    pinnedAttempts: 4,
    pinnedRetryMs: 1_000,
    log: () => {},
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
  };
  return { splits, probes, options };
}

const rolledBackToV1 = (splits: Split[][]) => expect(splits.at(-1)).toEqual([{ id: "v1", percentage: 100 }]);

test("old-version answers during the canary are asked again after a pause; the release then goes to 100%", async () => {
  const { splits, probes, options } = host([{ version: "v1" }, { version: "v1" }, { version: "v2" }]);
  const result = await rollout(options);
  expect(result).toMatchObject({ outcome: "deployed", reached: [10, 100] });
  expect(splits.at(-1)).toEqual([{ id: "v2", percentage: 100 }]);
  // wait-for-health probe, then three observation probes 1 s apart, every one pinned to v2
  expect(probes.map((p) => p.at)).toEqual([0, 15_000, 16_000, 17_000]);
  expect(new Set(probes.map((p) => p.pin))).toEqual(new Set(['demo-api="v2"']));
});

test("the new version answering unhealthy rolls back at once, without retries", async () => {
  const { splits, probes, options } = host([{ version: "v2", ok: false, status: 503 }]);
  const result = await rollout(options);
  expect(result.outcome).toBe("rolled-back");
  expect(result.detail).toBe("health check failed at 10%: status 503");
  expect(probes.length).toBe(2);
  rolledBackToV1(splits);
});

test("an answer without a version field that fails is a real failure, not a retry", async () => {
  const { splits, probes, options } = host([{ version: "", status: 500 }]);
  expect((await rollout(options)).outcome).toBe("rolled-back");
  expect(probes.length).toBe(2);
  rolledBackToV1(splits);
});

test("a pin ignored on every attempt still rolls back, after the bounded retries, and says so", async () => {
  const { splits, probes, options } = host(Array(10).fill({ version: "v1" }));
  const result = await rollout(options);
  expect(result.outcome).toBe("rolled-back");
  expect(result.detail).toBe(
    "health check failed at 10%: version v1 answered (expected v2); the pin was ignored 4 times in a row",
  );
  expect(probes.length).toBe(1 + 4);
  rolledBackToV1(splits);
});
