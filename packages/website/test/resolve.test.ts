import { expect, test } from "vitest";
import { fixedLookup, resolveDoh } from "../scripts/lib/resolve.ts";

const dohAnswer = (answers: Record<string, { type: number; data: string }[]>) =>
  (async (input: string | URL) => {
    const type = new URL(String(input)).searchParams.get("type") ?? "";
    return new Response(JSON.stringify({ Answer: answers[type] }));
  }) as typeof fetch;

test("health checks resolve over DNS-over-HTTPS, so a cached local NXDOMAIN cannot fail a deploy", async () => {
  const fake = dohAnswer({
    A: [
      { type: 5, data: "x.example." },
      { type: 1, data: "104.21.93.183" },
    ],
  });
  expect(await resolveDoh("kitdemo.example.com", fake)).toEqual(["104.21.93.183"]);
  expect(await resolveDoh("v6.example.com", dohAnswer({ AAAA: [{ type: 28, data: "2606:4700::1" }] }))).toEqual([
    "2606:4700::1",
  ]);
  expect(await resolveDoh("missing.example.com", dohAnswer({}))).toEqual([]);

  const seen: unknown[] = [];
  fixedLookup("2606:4700::1")("host", {}, (...args: unknown[]) => seen.push(args));
  fixedLookup("104.21.93.183")("host", { all: true }, (...args: unknown[]) => seen.push(args));
  expect(seen).toEqual([
    [null, "2606:4700::1", 6],
    [null, [{ address: "104.21.93.183", family: 4 }]],
  ]);
});
