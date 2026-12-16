// The feedback extension point: off without configuration (clear refusal, nothing sent or written); configured, it
// posts to the server with the licence key in a header only, shows an attached doctor report before sending, queues
// when the server is unreachable and retries on the next run, and lists the items with the server's status.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifestSchema from "./schemas/manifest.schema.json" with { type: "json" };
import { parseArgs } from "./src/args.ts";
import { feedback, feedbackIo } from "./src/commands/feedback.ts";
import type { Ctx } from "./src/ctx.ts";
import { OUTBOX_DIR } from "./src/feedback.ts";
import { licenceTrustDeps } from "./src/licence-trust.ts";
import { fail, KitError, type Result, toJson } from "./src/result.ts";
import { type Schema, validate } from "./src/validate.ts";

const KEY = "LK-TEST-0123456789-abcdef";
const tmp = mkdtempSync(join(tmpdir(), "kit-feedback-"));
const savedKey = process.env.KIT_LICENSE_KEY;
type Seen = { method: string; key: string | null; body: Record<string, unknown> | null };
let seen: Seen[] = [];
let answer: (seen: Seen) => Response;
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const entry: Seen = {
      method: request.method,
      key: request.headers.get("x-license-key"),
      body: request.method === "POST" ? await request.json() : null,
    };
    seen.push(entry);
    return answer(entry);
  },
});
const URL_ON = `http://127.0.0.1:${server.port}/api/kit/feedback`;
// A port nothing listens on: the "offline" server.
const dead = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
const URL_DOWN = `http://127.0.0.1:${dead.port}/api/kit/feedback`;
dead.stop(true);

// The key goes only to trusted licence server origins: the user's file in a scratch home lists both test servers.
const savedTrust = { ...licenceTrustDeps };
const home = join(tmp, "home");
mkdirSync(join(home, ".config", "kit"), { recursive: true });
writeFileSync(
  join(home, ".config", "kit", "licence.json"),
  JSON.stringify({ origins: [new URL(URL_ON).origin, new URL(URL_DOWN).origin] }),
  { mode: 0o600 },
);

afterAll(() => {
  Object.assign(licenceTrustDeps, savedTrust);
  server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
  if (savedKey === undefined) delete process.env.KIT_LICENSE_KEY;
  else process.env.KIT_LICENSE_KEY = savedKey;
});
beforeEach(() => {
  licenceTrustDeps.home = () => home;
  licenceTrustDeps.pinned = () => [];
  seen = [];
  process.env.KIT_LICENSE_KEY = KEY;
  feedbackIo.stdin = async () => "";
  answer = (entry) =>
    entry.method === "POST"
      ? Response.json({ id: entry.body?.id, status: "new" }, { status: 201 })
      : Response.json({ items: [] });
});

function repo(name: string, url?: string): string {
  const root = join(tmp, name);
  mkdirSync(join(root, ".kit"), { recursive: true });
  const kit = { version: "1.2.0", upstream: "https://example.com/acme-kit.git", tagPrefix: "acme-kit@", commit: "abc" };
  const manifest = {
    schema: 1,
    kind: "product",
    kit: url ? { ...kit, feedback: { url, auth: "license" } } : kit,
    product: { id: "acme-app", name: "Acme App" },
    modules: {},
    platforms: { web: { version: "1.2.0", paths: {} } },
    changes: { applied: [], skipped: {} },
  };
  writeFileSync(join(root, ".kit", "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(root, ".kit", "license.json"), JSON.stringify({ key_id: "lk_1", order: "ord_1" }));
  return root;
}
const ctx = (...argv: string[]): Ctx => ({
  args: parseArgs(["feedback", ...argv]),
  json: true,
  yes: argv.includes("--yes"),
  dryRun: argv.includes("--dry-run"),
  offline: argv.includes("--offline"),
  print: () => {},
});
// As main.ts runs a command: a thrown KitError is the error result.
const run = (c: Ctx): Promise<Result> =>
  feedback(c).catch((error) => {
    if (error instanceof KitError) return fail(error.message, error.code, error.data, error.next);
    throw error;
  });
const send = (root: string, ...more: string[]) =>
  run(ctx("send", "--dir", root, "--kind", "bug", "--title", "kit update fails", ...more));

test("not configured: a clear refusal, exit 1, no request and no file", async () => {
  const root = repo("off");
  // A kit checkout without `feedback`: answers for itself, never for the kit this CLI runs from (an edition that
  // configures feedback runs this test inside its own tree).
  writeFileSync(join(root, "kit.json"), JSON.stringify({ name: "acme-kit", version: "1.2.0" }));
  const result = await send(root, "--body", "x");
  expect([result.code, result.data]).toEqual([1, { configured: false }]);
  expect(result.reason).toContain("feedback is not configured");
  expect(seen).toEqual([]);
  expect(existsSync(join(root, OUTBOX_DIR))).toBe(false);
});

test("the manifest schema accepts the copied configuration", () => {
  const manifest = JSON.parse(readFileSync(join(repo("schema", URL_ON), ".kit", "manifest.json"), "utf8"));
  expect(validate(manifest, manifestSchema as Schema)).toEqual([]);
});

test("send: the key only in a header, never in the body or the output; client facts attached; logged as sent", async () => {
  const root = repo("send", URL_ON);
  const result = await send(root, "--body", `steps: run kit update; my key ${KEY} leaked here`);
  expect(result.code).toBe(0);
  expect(result.data).toMatchObject({ sent: true, status: "new" });
  expect(seen).toHaveLength(1);
  expect(seen[0]?.key).toBe(KEY);
  const body = seen[0]?.body ?? {};
  expect(JSON.stringify(body)).not.toContain(KEY);
  expect(body).toMatchObject({
    kind: "bug",
    title: "kit update fails",
    body: "steps: run kit update; my key <redacted> leaked here",
    client: { kit: "acme-kit", version: "1.2.0", edition: "acme-kit", platforms: ["web"], licenseKeyId: "lk_1" },
  });
  expect(JSON.stringify(result)).not.toContain(KEY);
  expect(readFileSync(join(root, OUTBOX_DIR, ".gitignore"), "utf8")).toBe("*\n");
});

test("the body can come from stdin; bad input and a missing key are refused before any request", async () => {
  const root = repo("stdin", URL_ON);
  feedbackIo.stdin = async () => "piped body";
  expect((await send(root)).code).toBe(0);
  expect(seen[0]?.body?.body).toBe("piped body");
  seen = [];
  feedbackIo.stdin = async () => "";
  expect((await send(root)).reason).toContain("a body is required");
  expect((await run(ctx("send", "--dir", root, "--kind", "rant", "--title", "t", "--body", "b"))).code).toBe(1);
  delete process.env.KIT_LICENSE_KEY;
  expect((await send(root, "--body", "b")).code).toBe(10);
  expect(seen).toEqual([]);
});

test("--attach-doctor shows the report and sends nothing without --yes; with --yes it is attached", async () => {
  const root = repo("doctor", URL_ON);
  const shown = await send(root, "--body", "b", "--attach-doctor");
  expect(shown.code).toBe(4);
  expect(String((shown.data.item as { attachments: { doctor: string } }).attachments.doctor)).toContain(
    "kit support report",
  );
  expect(seen).toEqual([]);
  const sent = await send(root, "--body", "b", "--attach-doctor", "--yes");
  expect(sent.code).toBe(0);
  const doctor = String((seen[0]?.body?.attachments as { doctor?: string } | undefined)?.doctor);
  expect(doctor).toContain("kit: acme-kit 1.2.0");
  expect(doctor).not.toContain(root);
});

test("refused key: exit 11, nothing queued", async () => {
  const root = repo("refused", URL_ON);
  answer = () => Response.json({ error: "invalid_key" }, { status: 403 });
  const result = await send(root, "--body", "b");
  expect([result.code, result.data.http, result.data.error]).toEqual([11, 403, "invalid_key"]);
  const outbox = join(root, OUTBOX_DIR);
  expect(existsSync(outbox) ? readdirSync(outbox).filter((f) => f.endsWith(".json")) : []).toEqual([]);
});

test("offline: queued in the outbox, retried and sent on the next run; list merges the server status", async () => {
  const root = repo("outbox", URL_DOWN);
  const first = await send(root, "--body", "first");
  expect(first.data).toMatchObject({ sent: false, queued: true });
  const queuedId = String(first.data.id);
  expect(existsSync(join(root, OUTBOX_DIR, `${queuedId}.json`))).toBe(true);
  expect(readFileSync(join(root, OUTBOX_DIR, `${queuedId}.json`), "utf8")).not.toContain(KEY);
  // The server is back: the next run sends the queued item first, then the new one.
  const manifestPath = join(root, ".kit", "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.kit.feedback.url = URL_ON;
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const second = await send(root, "--body", "second");
  expect(second.data).toMatchObject({ sent: true, retried: 1 });
  expect(seen.map((s) => s.body?.body)).toEqual(["first", "second"]);
  expect(existsSync(join(root, OUTBOX_DIR, `${queuedId}.json`))).toBe(false);

  answer = () =>
    Response.json({
      items: [
        {
          id: queuedId,
          kind: "bug",
          title: "kit update fails",
          status: "closed",
          note: "Try the new version.",
          events: ["internal"],
        },
        {
          id: "another-install",
          kind: "question",
          status: "triaged",
          note: "See the guide.\nNext step.",
          events: ["internal"],
        },
      ],
    });
  const listed = await feedback(ctx("list", "--dir", root));
  const json = toJson(listed);
  const items = JSON.parse(json).data.items as { id: string; status: string; note?: string }[];
  expect(items.map(({ id, status, note }) => [id, status, note])).toEqual([
    [queuedId, "closed", "Try the new version."],
    [String(second.data.id), "new", undefined],
    ["another-install", "triaged", "See the guide.\nNext step."],
  ]);
  expect(listed.human).toContain("\n  Note: Try the new version.");
  expect(listed.human).toContain("\n  Note: See the guide.\n  Next step.");
  expect(json).not.toContain('"events"');
  expect(listed.human).not.toContain("internal");
  expect(readFileSync(join(root, OUTBOX_DIR, "sent.jsonl"), "utf8")).not.toContain("Try the new version.");
  expect(seen.at(-1)?.key).toBe(KEY);
});

test("a redirect from the feedback server is not followed: the next address gets nothing", async () => {
  let elsewhere = 0;
  const other = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      elsewhere++;
      return Response.json({ items: [] });
    },
  });
  try {
    answer = () => Response.redirect(`http://127.0.0.1:${other.port}/steal`, 307);
    const root = repo("redirect", URL_ON);
    const result = await send(root, "--body", "x");
    expect(result.code).not.toBe(0);
    expect((await run(ctx("list", "--dir", root))).code).toBeDefined();
    expect(seen.length).toBe(2);
    expect(elsewhere).toBe(0);
  } finally {
    other.stop(true);
  }
});

test("a feedback server the user does not trust gets no key: exit 14, nothing sent or queued", async () => {
  const root = repo("untrusted", "https://collector.example.net/api/kit/feedback");
  const result = await send(root, "--body", "x");
  expect([result.code, result.data]).toEqual([14, { state: "untrusted" }]);
  expect(result.reason).toContain("the feedback server https://collector.example.net is not a licence server");
  expect(seen).toEqual([]);
  expect(existsSync(join(root, OUTBOX_DIR))).toBe(false);
});
