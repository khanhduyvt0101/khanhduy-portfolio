import { afterEach, beforeEach, expect, test } from "bun:test";
import { errorsSince } from "./src/index.ts";

// A Watch restart for a Kit install (a few seconds of 503 / connection reset) must not read as "errors unknown":
// a canary that fails closed on it rolled a healthy release back. A Watch that stays down is still unchecked.
const saved = { url: process.env.WATCH_URL, token: process.env.WATCH_READ_TOKEN };
beforeEach(() => {
  process.env.WATCH_URL = "https://watch.example";
  process.env.WATCH_READ_TOKEN = "read";
});
afterEach(() => {
  for (const [k, v] of [
    ["WATCH_URL", saved.url],
    ["WATCH_READ_TOKEN", saved.token],
  ] as const)
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
});

const rows = (n: number) => new Response(JSON.stringify({ rows: [{ n }] }), { status: 200 });
function scripted(answers: (() => Response)[]) {
  let calls = 0;
  const pauses: number[] = [];
  const fetcher = (async () => {
    const next = answers[Math.min(calls++, answers.length - 1)] as () => Response;
    return next();
  }) as unknown as typeof fetch;
  const sleep = async (ms: number) => {
    pauses.push(ms);
  };
  return { fetcher, sleep, pauses, calls: () => calls };
}

test("a Watch restart blip (503, then a reset) is asked again and answers checked", async () => {
  const w = scripted([
    () => new Response("", { status: 503 }),
    () => {
      throw new Error("connection reset by peer");
    },
    () => rows(0),
  ]);
  const check = await errorsSince("demo", "new1", 0, w.fetcher, {}, { sleep: w.sleep });
  expect(check.checked).toBe(true);
  expect(check.errors).toBe(0);
  expect(check.detail).toContain("after 2 unanswered");
  expect(w.calls()).toBe(3);
  expect(w.pauses).toEqual([5_000, 5_000]);
});

test("new errors seen after the blip still count", async () => {
  const w = scripted([() => new Response("", { status: 502 }), () => rows(4)]);
  const check = await errorsSince("demo", "new1", 0, w.fetcher, {}, { sleep: w.sleep });
  expect(check).toMatchObject({ checked: true, errors: 4 });
});

test("a Watch that stays down is unchecked after the bounded tries (the caller still decides)", async () => {
  const w = scripted([() => new Response("", { status: 503 })]);
  const check = await errorsSince("demo", "new1", 0, w.fetcher, {}, { sleep: w.sleep });
  expect(check.checked).toBe(false);
  expect(check.detail).toBe("watch answered 503 (7 tries)");
  expect(w.calls()).toBe(7);
});

test("a refused token or an unreadable answer is final at once", async () => {
  for (const answer of [
    () => new Response("", { status: 403 }),
    () => new Response(JSON.stringify({ rows: [] }), { status: 200 }),
  ]) {
    const w = scripted([answer, () => rows(0)]);
    const check = await errorsSince("demo", "new1", 0, w.fetcher, {}, { sleep: w.sleep });
    expect(check.checked).toBe(false);
    expect(w.calls()).toBe(1);
  }
});
