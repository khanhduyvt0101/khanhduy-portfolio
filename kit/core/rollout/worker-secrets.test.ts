import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkWorkerSecrets,
  deployAll,
  readSecretSpec,
  rollout,
  SECRETS_ADOPT_ENV,
  type Split,
  secretPrint,
  uploadVersion,
  uploadVersionAsync,
  type Worker,
  workersDriver,
} from "./src/index.ts";

const dirs: string[] = [];
const saved = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };
const cloudflare = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"].map((name) => [name, process.env[name]] as const);
const realFetch = globalThis.fetch;
// no dev session unless a test opens one
beforeEach(() => {
  for (const [name] of cloudflare) delete process.env[name];
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-worker-secrets-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  process.env.PATH = saved.PATH;
  if (saved.TMPDIR === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = saved.TMPDIR;
  delete process.env[SECRETS_ADOPT_ENV];
  globalThis.fetch = realFetch;
  for (const [name, value] of cloudflare)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fake `bunx wrangler`: serves a live version with these bindings, keeps the secrets file an upload was given. */
function fakeWrangler(
  live: { secrets: string[]; prints?: string } | "none" | "down",
  uploadFails = false,
  latest = "v1",
) {
  const dir = scratch();
  const bindings =
    typeof live === "object"
      ? [
          ...live.secrets.map((name) => ({ type: "secret_text", name })),
          ...(live.prints ? [{ type: "plain_text", name: "KIT_SECRET_PRINTS", text: live.prints }] : []),
        ]
      : [];
  writeFileSync(join(dir, "view.json"), JSON.stringify({ id: "v1", resources: { bindings } }));
  const status =
    live === "none"
      ? 'echo "This Worker does not exist on your account. [code: 10007]" >&2; exit 1'
      : live === "down"
        ? 'echo "Authentication error [code: 10000]" >&2; exit 1'
        : `echo '{"versions":[{"version_id":"v1","percentage":100}]}'`;
  writeFileSync(
    join(dir, "bunx"),
    `#!/bin/sh
echo "$*" >> "${dir}/calls"
file=; prev=; for a in "$@"; do [ "$prev" = --secrets-file ] && file="$a"; prev="$a"; done
[ -z "$file" ] || { cp "$file" "${dir}/sent.json"; ls -l "$file" | cut -c1-10 > "${dir}/mode"; }
case "$*" in
  *"deployments status"*) ${status} ;;
  *"versions list"*) echo '[{"id":"v0","number":1},{"id":"${latest}","number":2}]' ;;
  *"versions view"*) cat "${dir}/view.json" ;;
  *"versions upload"*) ${uploadFails ? "exit 1" : `echo '{"type":"version-upload","version_id":"v2"}' > "$WRANGLER_OUTPUT_FILE_PATH"`} ;;
esac
`,
  );
  chmodSync(join(dir, "bunx"), 0o755);
  process.env.PATH = `${dir}:${saved.PATH}`;
  process.env.TMPDIR = scratch();
  const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
  return {
    calls: () => read("calls"),
    sent: () => JSON.parse(read("sent.json") || "null"),
    mode: () => read("mode").trim(),
    left: () => readdirSync(process.env.TMPDIR as string),
  };
}

const cf = { dryRun: false };
const worker = (secrets?: Worker["secrets"]): Worker => ({ cwd: ".", config: "w.json", name: "acme-api", secrets });
const print = (name: string, value: string) => `${name}=${secretPrint("acme-api", name, value)}`;

test("a value changed in the vault goes with the version that needs it; the log names it, never a value", async () => {
  const host = fakeWrangler({
    secrets: ["AI_KEY", "SALT"],
    prints: `${print("AI_KEY", "old-value")},${print("SALT", "salt-value")}`,
  });
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const id = await uploadVersionAsync(cf, worker({ values: { AI_KEY: "new-value", SALT: "salt-value" } }), "abc");
    expect(id).toBe("v2");
    const lines = log.mock.calls.flat().join("\n");
    expect(lines).toContain("CHANGED since the live version: AI_KEY");
    expect(lines).not.toContain("SALT");
    expect(lines).not.toMatch(/-value/);
  } finally {
    log.mockRestore();
  }
  // every vault value is sent: an omitted one is inherited from the latest upload, maybe a rolled-back one
  expect(host.sent()).toEqual({ AI_KEY: "new-value", SALT: "salt-value" });
  expect(host.calls()).toContain(print("AI_KEY", "new-value"));
  expect(host.calls()).not.toMatch(/-value/);
  expect(host.mode()).toBe("-rw-------");
  expect(host.left()).toEqual([]);
});

test("a secret never compared with the vault stops the release by name until it is held or adopted", async () => {
  const host = fakeWrangler({ secrets: ["AI_KEY", "PARTNER_KEY"] });
  const values = { AI_KEY: "a", PARTNER_KEY: "b" };
  await expect(uploadVersionAsync(cf, worker({ values }), "abc")).rejects.toThrow(
    /never compared with the vault: AI_KEY, PARTNER_KEY \(CLOUDFLARE_API_TOKEN is not set\)\. Nothing was uploaded/,
  );
  expect(host.calls()).not.toContain("versions upload");
  const held = { values, hold: { PARTNER_KEY: "the partner still uses the first key" } };
  await expect(uploadVersionAsync(cf, worker(held), "abc")).rejects.toThrow(
    /vault: AI_KEY \(CLOUDFLARE_API_TOKEN is not set\)\. Nothing/,
  );
  process.env[SECRETS_ADOPT_ENV] = "AI_KEY";
  await uploadVersionAsync(cf, worker(held), "abc");
  expect(host.sent()).toEqual({ AI_KEY: "a" });
  expect(host.calls()).not.toContain("PARTNER_KEY=");
});

test("a required secret this machine lacks stays on the Worker; one on neither side stops the release", async () => {
  fakeWrangler({ secrets: ["SPEND_KEY"] });
  const plan = await checkWorkerSecrets(cf, worker({ values: { NEW: "n" }, required: ["SPEND_KEY", "NEW"] }));
  expect(plan).toMatchObject({ kept: ["SPEND_KEY"], added: ["NEW"], changed: [], missing: [] });
  await expect(checkWorkerSecrets(cf, worker({ values: {}, required: ["AI_KEY"] }))).rejects.toThrow(
    "missing in the vault and on the Worker: AI_KEY",
  );
});

test("a new Worker takes every value; an unreadable one is never taken for a new one", async () => {
  fakeWrangler("none");
  expect((await checkWorkerSecrets(cf, worker({ values: { AI_KEY: "a" } })))?.added).toEqual(["AI_KEY"]);
  fakeWrangler("down");
  await expect(checkWorkerSecrets(cf, worker({ values: { AI_KEY: "a" } }))).rejects.toThrow("not readable");
});

test("the secrets file is removed when the upload fails; the blocking calls refuse a Worker with secrets", async () => {
  const host = fakeWrangler("none", true);
  await expect(uploadVersionAsync(cf, worker({ values: { AI_KEY: "a" } }), "abc")).rejects.toThrow("failed");
  expect(host.left().filter((name) => name.startsWith("kit-secrets-"))).toEqual([]);
  expect(() => uploadVersion(cf, worker({ values: { AI_KEY: "a" } }), "abc")).toThrow("uploadVersionAsync");
  expect(() => deployAll(cf, worker({ values: { AI_KEY: "a" } }), "abc")).toThrow("deployAllAsync");
});

test("without `secrets` nothing is compared or sent", async () => {
  const host = fakeWrangler({ secrets: ["AI_KEY"] });
  await uploadVersionAsync(cf, worker(), "abc");
  expect(host.calls().trim().split("\n")).toHaveLength(1);
  expect(host.calls()).not.toContain("--secrets-file");
});

test("secret spec: commands print the values, a failing one is required but empty, a hold needs a reason", () => {
  const file = join(scratch(), "worker-secrets.json");
  const spec = (value: unknown) => writeFileSync(file, JSON.stringify(value));
  spec({
    AI_KEY: "printf 'two\\nlines\\n'",
    GONE: "exit 3",
    MAYBE: { command: "true", optional: true },
    PARTNER_KEY: { hold: "the partner still uses the first key" },
  });
  expect(readSecretSpec(file)).toEqual({
    values: { AI_KEY: "two\nlines" },
    required: ["AI_KEY", "GONE"],
    hold: { PARTNER_KEY: "the partner still uses the first key" },
  });
  spec({ PARTNER_KEY: { hold: "" } });
  expect(() => readSecretSpec(file)).toThrow("needs a reason");
});

/** Cloudflare's dev session API: runs the probe the Kit uploads with the values the Worker holds. */
function fakeSession(held: Record<string, string>) {
  process.env.CLOUDFLARE_API_TOKEN = "token";
  process.env.CLOUDFLARE_ACCOUNT_ID = "acme";
  let code = "";
  const seen: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push(`${init?.method ?? "GET"} ${url}`);
    const result = (value: unknown) => Response.json({ success: true, result: value });
    if (url.endsWith("/workers/subdomain/edge-preview")) return result({ token: "session" });
    if (url.endsWith("/workers/subdomain")) return result({ subdomain: "acme" });
    if (url.endsWith("/scripts/acme-api/edge-preview")) {
      const form = init?.body as FormData;
      code = await (form.get("probe.mjs") as File).text();
      return result({ preview_token: "preview" });
    }
    if (url !== "https://acme-api.acme.workers.dev/") return new Response("unexpected", { status: 500 });
    const file = join(scratch(), "probe.mjs");
    writeFileSync(file, code);
    const module = await import(file);
    return module.default.fetch(new Request(url, { headers: init?.headers as Record<string, string> }), held);
  }) as typeof fetch;
  return { seen, code: () => code };
}

/** A Worker directory with a committed spec; the values come from the commands. */
function specWorker(spec: Record<string, unknown>): Worker {
  const cwd = scratch();
  writeFileSync(join(cwd, "worker-secrets.acme-api.json"), JSON.stringify(spec));
  return { cwd, config: "w.json", name: "acme-api" };
}

test("a committed spec turns the comparison on, and a first release needs no adoption when the values are the same", async () => {
  const host = fakeWrangler({ secrets: ["AI_KEY", "SALT"] });
  const session = fakeSession({ AI_KEY: "a-value", SALT: "s-value" });
  const target = specWorker({ AI_KEY: "printf a-value", SALT: "printf s-value" });
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await uploadVersionAsync(cf, target, "abc");
    expect(log.mock.calls.flat().join("\n")).toContain("first compared now, same value: AI_KEY, SALT");
  } finally {
    log.mockRestore();
  }
  expect(host.sent()).toEqual({ AI_KEY: "a-value", SALT: "s-value" });
  expect(session.code()).not.toMatch(/-value/);
  // only the dev session: nothing under the script's versions, deployments or secrets
  expect(session.seen.filter((call) => call.startsWith("POST"))).toEqual([
    "POST https://api.cloudflare.com/client/v4/accounts/acme/workers/scripts/acme-api/edge-preview",
  ]);
});

test("an outdated secret of a Worker no release compared stops the release by name, before the upload", async () => {
  const host = fakeWrangler({ secrets: ["AI_KEY", "SALT"] });
  fakeSession({ AI_KEY: "old", SALT: "s" });
  const target = specWorker({ AI_KEY: "printf new", SALT: "printf s" });
  await expect(uploadVersionAsync(cf, target, "abc")).rejects.toThrow(
    "acme-api: the Worker holds another value than the vault: AI_KEY. Nothing was uploaded.",
  );
  expect(host.calls()).not.toContain("versions upload");
  expect(() => uploadVersion(cf, target, "abc")).toThrow("uploadVersionAsync");
});

test("after a rolled-back release the dev session would show the wrong version: not asked, the release stops", async () => {
  fakeWrangler({ secrets: ["AI_KEY"] }, false, "v2");
  const session = fakeSession({ AI_KEY: "a" });
  await expect(checkWorkerSecrets(cf, specWorker({ AI_KEY: "printf a" }))).rejects.toThrow(
    "never compared with the vault: AI_KEY (the latest uploaded version is not the live one)",
  );
  expect(session.seen).toEqual([]);
});

test("a secret the Worker holds and the spec forgot is named in the log", async () => {
  fakeWrangler({ secrets: ["AI_KEY", "CHAT_KEY"], prints: print("AI_KEY", "a") });
  const plan = await checkWorkerSecrets(cf, worker({ values: { AI_KEY: "a" } }));
  expect(plan?.unlisted).toEqual(["CHAT_KEY"]);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await uploadVersionAsync(cf, worker({ values: { AI_KEY: "a" } }), "abc");
    expect(log.mock.calls.flat().join("\n")).toMatch(/NOT COMPARED.*: CHAT_KEY/);
  } finally {
    log.mockRestore();
  }
});

test("a Worker with secrets and no spec is released, and the log names what no release compares", async () => {
  fakeWrangler({ secrets: ["AI_KEY"] });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(await workersDriver(cf, worker(), "abc").upload()).toBe("v2");
    expect(warn.mock.calls.flat().join("\n")).toMatch(/AI_KEY.*worker-secrets\.acme-api\.json/);
    warn.mockClear();
    await workersDriver(cf, worker({ values: {}, hold: {} }), "abc").upload();
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

/** One rollout against a fake host whose provider answers `credentials`. */
async function release(
  credentials: () => { ok: boolean; detail: string; otherVersion?: string },
  stages = [10, 100],
  current: string | undefined = "v1",
) {
  const splits: Split[][] = [];
  const asked: (string | undefined)[] = [];
  let clock = 0;
  const result = await rollout({
    name: "acme-api",
    release: "abc",
    driver: {
      current: () => current,
      upload: () => "v2",
      split: (parts) => {
        splits.push(parts);
        return true;
      },
      deployAll: () => {},
    },
    health: async () => ({ ok: true, detail: "ok" }),
    credentials: async (version) => {
      asked.push(version);
      return credentials();
    },
    stages,
    observeMs: 60_000,
    log: () => {},
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  return { result, splits, asked };
}

test("credential check: a key the provider refuses rolls back at the first stage", async () => {
  const { result, splits, asked } = await release(() => ({ ok: false, detail: "ai: 403" }));
  expect(result).toMatchObject({ outcome: "rolled-back", reached: [10], detail: "credential check failed: ai: 403" });
  expect(splits.at(-1)).toEqual([{ id: "v1", percentage: 100 }]);
  expect(asked).toEqual(["v2", "v2", "v2"]);
});

test("credential check: asked once per release when it passes; a blip or a late pin is asked again", async () => {
  const good = await release(() => ({ ok: true, detail: "ok" }));
  expect(good.result.outcome).toBe("deployed");
  expect(good.asked).toEqual(["v2"]);
  const answers = [
    { ok: false, detail: "timeout" },
    { ok: false, detail: "version v1", otherVersion: "v1" },
    { ok: false, detail: "version v1", otherVersion: "v1" },
    { ok: false, detail: "version v1", otherVersion: "v1" },
  ];
  const late = await release(() => answers.shift() ?? { ok: true, detail: "ok" });
  expect(late.result.outcome).toBe("deployed");
});

test("credential check: also without a canary stage and on a first deploy", async () => {
  const slot = await release(() => ({ ok: false, detail: "ai: 401" }), [100]);
  expect(slot.result).toMatchObject({ outcome: "rolled-back", reached: [100] });
  const first = await release(() => ({ ok: false, detail: "ai: 401" }), [10, 100], "");
  expect(first.result).toMatchObject({ outcome: "failed", detail: expect.stringContaining("ai: 401") });
});
