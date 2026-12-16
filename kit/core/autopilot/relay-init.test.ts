import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRelay } from "./src/sandbox/relay.ts";
import { relayCheck, relayInit } from "./src/sandbox/relay-init.ts";

// Why these tests (testing.md rule 2): the relay file holds the model login of a buyer's machine. Pinned: it is
// written 0600 and accepted by the runner's own check, the login never shows in the output, an argument is never
// a source of it, and a link at the target is refused (root would write through it). --check is what an installer's
// own --check calls: a rotated login or a loose mode must show as drift, and it never writes.

const dir = mkdtempSync(join(tmpdir(), "kit-relay-init-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const SECRET = "acme-plan-login-value";

test("relay init writes a 0600 file the runner accepts, from the env var or stdin, and never prints the login", async () => {
  const out = join(dir, "relay.json");
  const human = await relayInit({ provider: "claude-plan", out }, { CLAUDE_CODE_OAUTH_TOKEN: SECRET });
  expect(human).not.toContain(SECRET);
  expect(statSync(out).mode & 0o777).toBe(0o600);
  const relay = loadRelay(out);
  expect(relay.headers.authorization).toBe(`Bearer ${SECRET}`);
  expect(relay.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("kit-relay");
  expect(relay.models).toEqual(["claude-sonnet-*", "claude-haiku-*"]);

  const viaStdin = join(dir, "openai.json");
  await relayInit({ provider: "openai", out: viaStdin, stdin: "1" }, {}, async () => "acme-openai-key\n");
  expect(loadRelay(viaStdin).headers.authorization).toBe("Bearer acme-openai-key");

  // no login: refused, and an argument is no source (there is no flag for it)
  await expect(relayInit({ provider: "anthropic", out: join(dir, "none.json") }, {})).rejects.toThrow(
    /ANTHROPIC_API_KEY/,
  );
  await expect(relayInit({ provider: "gemini", out }, { CLAUDE_CODE_OAUTH_TOKEN: SECRET })).rejects.toThrow(
    /--provider/,
  );
});

test("relay init refuses a link at the target", async () => {
  const target = join(dir, "elsewhere");
  writeFileSync(target, "keep\n");
  const link = join(dir, "link.json");
  symlinkSync(target, link);
  await expect(relayInit({ provider: "anthropic", out: link }, { ANTHROPIC_API_KEY: "k-acme" })).rejects.toThrow(
    /not a regular file/,
  );
  expect(readFileSync(target, "utf8")).toBe("keep\n");
});

test("relay init --check reports drift without writing, and init leaves an identical file alone", async () => {
  const out = join(dir, "check.json");
  const env = { CLAUDE_CODE_OAUTH_TOKEN: SECRET };
  const flags = { provider: "claude-plan", out, models: "claude-sonnet-*,claude-haiku-*,claude-3-5-haiku-*" };
  expect(await relayCheck(flags, env)).toEqual({ ok: false, human: `differs: ${out}` }); // missing
  expect(() => statSync(out)).toThrow(); // --check wrote nothing
  await relayInit(flags, env);
  const r = await relayCheck(flags, env);
  expect(r.ok).toBe(true);
  expect(r.human).not.toContain(SECRET);
  const before = statSync(out).mtimeMs;
  expect(await relayInit(flags, env)).toContain("unchanged");
  expect(statSync(out).mtimeMs).toBe(before);
  // a rotated login, other models or a loose mode = drift
  expect((await relayCheck(flags, { CLAUDE_CODE_OAUTH_TOKEN: "acme-rotated" })).ok).toBe(false);
  expect((await relayCheck({ ...flags, models: "claude-sonnet-*" }, env)).ok).toBe(false);
  chmodSync(out, 0o644);
  expect((await relayCheck(flags, env)).ok).toBe(false);
  await relayInit(flags, env); // rewrites it 0600
  expect(statSync(out).mode & 0o777).toBe(0o600);
  expect((await relayCheck(flags, env)).ok).toBe(true);
});

test("the CLI's --check is a flag without a value and never writes", () => {
  const out = join(dir, "cli-check.json");
  const p = Bun.spawnSync(
    [
      "bun",
      join(import.meta.dir, "src/main.ts"),
      "sandbox",
      "relay",
      "init",
      "--provider",
      "claude-plan",
      "--stdin",
    ].concat(["--out", out, "--check"]),
    { stdin: new TextEncoder().encode(SECRET), env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: "" } },
  );
  expect(p.exitCode).toBe(1);
  expect(`${p.stdout}${p.stderr}`).not.toContain(SECRET);
  expect(() => statSync(out)).toThrow();
});
