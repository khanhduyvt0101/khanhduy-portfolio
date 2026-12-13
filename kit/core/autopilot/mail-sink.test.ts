// The `mail` report sink (docs/standards/reporting.md rule 1): one report = one mail through an HTTP mail hook.
// Off unless a product lists it; the network is a stand-in.
import { expect, test } from "bun:test";
import { deliver, reportMail } from "./src/report.ts";
import type { ReportSink, Settings } from "./src/types.ts";

const row = {
  product: "acme-notes",
  job: "bugfix",
  severity: "needs you",
  text: "[acme-notes] bugfix · needs you: approve <the> plan & price\ndo: needs: owner(money) Approve it.",
} as Parameters<typeof deliver>[1];

const settings = (sinks: ReportSink[]) => ({ report: { sinks } }) as Settings;

test("off by default; a listed mail sink posts {to, subject, text, html} with the secret in headers only", async () => {
  const calls: { url: string; headers: Record<string, string>; body: Record<string, string> }[] = [];
  let status = 200;
  const net = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    return new Response("{}", { status });
  }) as unknown as typeof fetch;
  const s = settings([
    { type: "mail", to: "owner@example.com", urlEnv: "MAIL_HOOK_URL", secretEnv: "MAIL_HOOK_SECRET" },
  ]);
  const env = { MAIL_HOOK_URL: "https://mail.example.com/send", MAIL_HOOK_SECRET: "hook-secret-value" };
  expect(await deliver(s, row, { env, fetch: net })).toBe(true);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe("https://mail.example.com/send");
  expect(calls[0]?.body).toEqual({
    to: "owner@example.com",
    subject: "[acme-notes] bugfix · needs you: approve <the> plan & price",
    text: row.text,
    html: expect.stringContaining("approve &lt;the&gt; plan &amp; price\ndo: needs: owner(money)"),
  });
  expect(calls[0]?.headers).toMatchObject({
    authorization: "Bearer hook-secret-value",
    "x-watch-relay-secret": "hook-secret-value",
  });
  expect(JSON.stringify(calls[0]?.body)).not.toContain("hook-secret-value");
  // not delivered (the report stays held and is retried): the hook refuses, or a named variable is not set
  status = 502;
  expect(await deliver(s, row, { env, fetch: net })).toBe(false);
  expect(await deliver(s, row, { env: { MAIL_HOOK_URL: env.MAIL_HOOK_URL }, fetch: net })).toBe(false);
  expect(await deliver(s, row, { env: {}, fetch: net })).toBe(false);
  expect(calls).toHaveLength(2);
  expect(reportMail("o@example.com", { text: "" }).subject).toBe("report");
});
