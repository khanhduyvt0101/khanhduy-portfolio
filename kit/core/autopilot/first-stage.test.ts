import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIRST_STAGE_QUESTIONS, firstStage } from "./scripts/first-stage.ts";
import { firstStageReport } from "./scripts/first-stage-report.ts";

// The shadow first stage of the second check (security.md rule 4): scores per category or no answer; never a verdict.
const dir = mkdtempSync(join(tmpdir(), "first-stage-"));
const diff = join(dir, "change.diff");
writeFileSync(diff, "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n");
const argv = ["--diff", diff, "--model", "m-1", "--key-env", "K", "--url", "https://decide.example/v1/decisions"];
const env = { K: "key" };
let seen: { headers: Headers; body: { model: string; input: string; questions: Record<string, unknown> } } | null =
  null;
const answer = (answers: Record<string, unknown>, status = 200, extra: Record<string, unknown> = {}): typeof fetch =>
  (async (_url: unknown, init?: RequestInit) => {
    seen = { headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
    const a = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, { type: "noul", noul: v }]));
    return Response.json({ answers: a, ...extra }, { status });
  }) as unknown as typeof fetch;
const all = (v: unknown) => Object.fromEntries(Object.keys(FIRST_STAGE_QUESTIONS).map((k) => [k, v]));

test("scores every category; the diff goes in fenced by this call's nonce, the key only as a header", async () => {
  const r = await firstStage(argv, env, answer({ ...all(0.01), exec: 0.93 }));
  expect(r.code).toBe(0);
  expect(JSON.parse(r.line).scores).toMatchObject({ exec: 0.93, network: 0.01 });
  expect(seen?.headers.get("x-goog-api-key")).toBe("key");
  expect(seen?.body.model).toBe("m-1");
  const fence = /^DIFF-([0-9a-f]{24})\n/.exec(seen?.body.input ?? "")?.[1];
  expect(seen?.body.input.endsWith(`DIFF-${fence}`)).toBe(true);
  expect(Object.keys(seen?.body.questions ?? {}).sort()).toEqual(Object.keys(FIRST_STAGE_QUESTIONS).sort());
});

test("no scores on an HTTP error, a provider block, a missing or out-of-range answer, no key or a non-https url", async () => {
  expect((await firstStage(argv, env, answer(all(0.1), 429))).code).toBe(1);
  expect((await firstStage(argv, env, answer({}, 200, { prompt_feedback: { block_reason: "safety" } }))).code).toBe(1);
  expect((await firstStage(argv, env, answer({ ...all(0.1), exec: 1.5 }))).code).toBe(1);
  expect((await firstStage(argv, env, answer({ exec: 0.1 }))).code).toBe(1);
  expect((await firstStage(argv, {}, answer(all(0.1)))).code).toBe(1);
  const http = argv.map((a) => (a.startsWith("https://") ? "http://decide.example" : a));
  expect((await firstStage(http, env, answer(all(0.1)))).code).toBe(1);
  expect(
    (await firstStage(argv, env, (async () => Promise.reject(new Error("net"))) as unknown as typeof fetch)).code,
  ).toBe(1);
});

test("calibration report: per-category threshold just above every allowed score; ready only with enough allowed", () => {
  const ok = (exec: number) => ({ scores: { exec, network: 0.01 }, second: "ok" });
  const rows = [
    ok(0.1),
    ok(0.42),
    ok(0.2),
    { scores: { exec: 0.95, network: 0.9 }, second: "hold" },
    { error: "exit 1" },
  ];
  const r = firstStageReport(rows, 3);
  expect([r.allowed, r.held, r.errors, r.ready]).toEqual([3, 1, 1, true]);
  const exec = r.categories.find((c) => c.category === "exec");
  expect([exec?.threshold, exec?.caught]).toEqual([0.5, 1]);
  expect(firstStageReport([ok(0.9)], 150).categories[0]).toMatchObject({ threshold: 0.95, caught: 0 });
  expect(firstStageReport(rows).ready).toBe(false);
  // incomplete score sets are no evidence (149 exec-only rows + 1 network-only row is not "ready")
  const partial = [
    ...Array.from({ length: 149 }, () => ({ scores: { exec: 0.1 }, second: "ok" })),
    { scores: { network: 0.1 }, second: "ok" },
  ];
  const p = firstStageReport(partial);
  expect([p.allowed, p.incomplete, p.ready]).toEqual([0, 150, false]);
});
