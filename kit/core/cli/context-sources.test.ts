// `kit context` source fallbacks: runner env token names (watch), cashbook client credentials, host feedbackctl.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { feedbackProvider, PROVIDERS, type ProviderEnv } from "./src/commands/context.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-context-sources-"));
const SECRET = "s3cret";
const seen: { path: string; auth: string | null; client: string | null; ok?: boolean }[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const entry: (typeof seen)[number] = {
      path: `${url.pathname}${url.search}`,
      auth: req.headers.get("authorization"),
      client: req.headers.get("x-spend-client"),
    };
    seen.push(entry);
    if (url.pathname === "/api/kit/context")
      return req.headers.get("authorization") === "Bearer w-read"
        ? Response.json({ kind: "watch" })
        : new Response("no", { status: 401 });
    if (url.pathname === "/v1/guard/state") {
      const body = await req.text();
      const enc = new TextEncoder();
      const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
      const digest = hex(await crypto.subtle.digest("SHA-256", enc.encode(body)));
      const h = (k: string) => req.headers.get(k) ?? "";
      const key = await crypto.subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, [
        "sign",
      ]);
      const want = hex(
        await crypto.subtle.sign(
          "HMAC",
          key,
          enc.encode(`${h("x-spend-client")}.${h("x-spend-timestamp")}.${h("x-spend-nonce")}.${digest}`),
        ),
      );
      entry.ok = want === h("x-spend-signature");
      if (!entry.ok) return new Response("bad sig", { status: 401 });
      const p = JSON.parse(body) as { project: string };
      return Response.json({ project: p.project, env: "production", vendors: {}, rules: [] });
    }
    return new Response("?", { status: 404 });
  },
});
afterAll(() => {
  server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});
const base = `http://127.0.0.1:${server.port}`;
const KEYS = [
  "WATCH_URL",
  "WATCH_PROJECT",
  "WATCH_READ_TOKEN",
  "WATCH_TOKEN",
  "WATCH_WRITE_TOKEN",
  "CASHBOOK_URL",
  "CASHBOOK_CLIENT",
  "CASHBOOK_SECRET",
  "SPEND_URL",
  "SPEND_CLIENT",
  "SPEND_SECRET",
  "FEEDBACKCTL_URL",
  "FEEDBACKCTL_TOKEN",
];
beforeEach(() => {
  for (const k of KEYS) delete process.env[k];
});
const provider = (id: string) => PROVIDERS.find((p) => p.id === id) as (typeof PROVIDERS)[number];
const env = (services: Record<string, unknown> = {}) =>
  ({
    root: ".",
    job: "insights",
    kind: "insights",
    manifest: { product: { id: "acme" } },
    config: { services },
    offline: false,
  }) as unknown as ProviderEnv;

test("watch: a configured tokenEnv missing from the runner env falls back to the token names it does carry", async () => {
  process.env.WATCH_TOKEN = "w-read"; // one product's config named WATCH_READ_TOKEN, another runner had WATCH_TOKEN
  const data = await provider("watch").run(env({ watch: { url: base, tokenEnv: "WATCH_READ_TOKEN" } }));
  expect(data).toEqual({ kind: "watch" });
  expect(seen.at(-1)?.auth).toBe("Bearer w-read");
});

test("watch: no services.watch -> the runner's WATCH_URL (+ WATCH_PROJECT) and its write token", async () => {
  process.env.WATCH_URL = base;
  process.env.WATCH_PROJECT = "acme-web";
  process.env.WATCH_WRITE_TOKEN = "w-read";
  await provider("watch").run(env());
  expect(seen.at(-1)?.path).toContain("project=acme-web");
  await expect(provider("watch").run(env({}))).resolves.toBeDefined();
  delete process.env.WATCH_URL;
  await expect(provider("watch").run(env())).rejects.toThrow(/not configured/);
});

test("cashbook: without a read token the product's client credentials read its signed guard state", async () => {
  process.env.CASHBOOK_URL = base;
  process.env.CASHBOOK_CLIENT = "acme-worker";
  process.env.CASHBOOK_SECRET = SECRET;
  const data = (await provider("cashbook").run(env({ cashbook: { url: base } }))) as Record<string, unknown>;
  expect(data).toMatchObject({ source: "guard-state", project: "acme" });
  expect(seen.at(-1)).toMatchObject({ path: "/v1/guard/state", client: "acme-worker", ok: true });
  // not configured at all: the same
  await expect(provider("cashbook").run(env())).resolves.toMatchObject({ project: "acme" });
  for (const k of ["CASHBOOK_URL", "CASHBOOK_CLIENT", "CASHBOOK_SECRET"]) delete process.env[k];
  await expect(provider("cashbook").run(env())).rejects.toThrow(/not configured/);
});

test("feedback: no config and no token in the env -> the host feedbackctl (token stays in its own store read)", async () => {
  const bin = join(tmp, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(tmp, "args");
  writeFileSync(
    join(bin, "feedbackctl"),
    `#!/bin/sh\necho "$@" > ${log}\necho '{"reports":[{"id":"r1","kind":"bug","platform":"web","status":"new","internal":false,"app_version":"1","bug_id":null,"message_preview":"x","created_at":0}],"next_cursor":null}'\n`,
  );
  chmodSync(join(bin, "feedbackctl"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const data = (await feedbackProvider.run(env())) as Record<string, unknown>;
    expect(data).toMatchObject({ open: 1, byStatus: { new: 1 } });
    expect(readFileSync(log, "utf8")).toContain("list --app acme --status open");
  } finally {
    process.env.PATH = path;
  }
});
