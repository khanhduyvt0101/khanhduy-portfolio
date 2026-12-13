// `kit context` feedback provider: reads open reports from the Feedback service's admin API.
import { afterAll, expect, test } from "bun:test";
import { feedbackProvider, type ProviderEnv } from "./src/commands/context.ts";

const seen: { path: string; auth: string | null }[] = [];
const server = Bun.serve({
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    seen.push({ path: `${url.pathname}${url.search}`, auth: req.headers.get("authorization") });
    if (req.headers.get("authorization") !== "Bearer t0k") return new Response("no", { status: 401 });
    const report = (id: string, status: string, deleted = false) => ({
      id,
      kind: "bug",
      platform: "ios",
      status,
      internal: false,
      app_version: "1.2.0",
      bug_id: null,
      message_preview: "crash on open",
      created_at: Date.UTC(2026, 11, 6),
      deleted,
    });
    return Response.json({
      reports: [report("a", "new"), report("b", "triaged"), report("c", "new", true)],
      next_cursor: null,
    });
  },
});
afterAll(() => server.stop(true));

const env = (feedback?: { url: string; tokenEnv?: string; project?: string }) =>
  ({
    root: ".",
    job: "bugfix",
    kind: "bugfix",
    manifest: { product: { id: "acme" } },
    config: { services: feedback ? { feedback } : {} },
    offline: false,
  }) as unknown as ProviderEnv;

test("open reports of the product from /admin/v1/feedback with the FEEDBACKCTL_TOKEN bearer", async () => {
  process.env.FEEDBACKCTL_TOKEN = "t0k";
  const data = (await feedbackProvider.run(env({ url: `http://127.0.0.1:${server.port}` }))) as Record<string, unknown>;
  expect(seen.at(-1)?.path).toBe("/admin/v1/feedback?app=acme&status=open&limit=50");
  expect(data).toMatchObject({ open: 2, more: false, byStatus: { new: 1, triaged: 1 } });
  expect((data.reports as { id: string }[]).map((r) => r.id)).toEqual(["a", "b"]);
});

test("unavailable without config, without token, or on a refused token", async () => {
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent"; // no feedbackctl on this PATH
  delete process.env.FEEDBACKCTL_URL;
  try {
    await expect(feedbackProvider.run(env())).rejects.toThrow(/not configured/);
    await expect(feedbackProvider.run(env({ url: "http://x", tokenEnv: "KIT_TEST_NO_SUCH_TOKEN" }))).rejects.toThrow(
      /KIT_TEST_NO_SUCH_TOKEN is not set/,
    );
    process.env.KIT_TEST_BAD = "bad";
    await expect(
      feedbackProvider.run(env({ url: `http://127.0.0.1:${server.port}`, tokenEnv: "KIT_TEST_BAD", project: "x" })),
    ).rejects.toThrow(/HTTP 401/);
    expect(seen.at(-1)?.path).toContain("app=x");
  } finally {
    process.env.PATH = path;
  }
});
