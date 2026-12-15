// `kit tools`: installs and checks of the included tools against fakes only (no network, no real install). The
// fakes are real processes on a private PATH: an installer script served by a fake fetch, the tool binaries, a
// ShowTake MCP server speaking JSON-RPC over stdio, and stand-ins for claude, hdiutil, spctl, ditto, sw_vers, open.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "./src/args.ts";
import { tools } from "./src/commands/tools.ts";
import type { Ctx } from "./src/ctx.ts";
import { spawnRun, type ToolDeps } from "./src/tools/lib.ts";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const GOOD_KEY = "LIFE-TIME-GOOD-KEY1";
const sh = (file: string, body: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
};

const IM_FAKE = `S="$FAKE_STATE"
case "$1" in
  version) echo "0.9.0" ;;
  init) touch "$S/im-init"; echo "initialized" ;;
  health) [ -f "$S/im-serving" ] && echo '{"ok":true}' || { echo '{"ok":false}'; exit 1; } ;;
  license) if [ -f "$S/im-licensed" ]; then echo '{"state":"licensed","plan":"lifetime","summary":"Lifetime"}'; else echo '{"state":"free","summary":"5 free posts left"}'; fi ;;
  activate) if [ "$2" = "${GOOD_KEY}" ]; then touch "$S/im-licensed"; echo "activated"; else echo "licence key $2 was not recognized"; exit 1; fi ;;
  accounts) [ -f "$S/im-accounts.json" ] && cat "$S/im-accounts.json" || echo '[]' ;;
  *) echo "unknown $1"; exit 2 ;;
esac`;

/** The fake official installer: puts the fake server in ~/.local/bin (off PATH, like a user install). */
const installer = (launchd: boolean) => `#!/bin/sh
# fake installer
echo "$@" > "$FAKE_STATE/installer-args"
mkdir -p "$HOME/.local/bin" && cp "$FAKE_STATE/im-server" "$HOME/.local/bin/indiemarketer-server"
for a in "$@"; do case "$a" in --systemd${launchd ? "|--launchd" : ""}) touch "$FAKE_STATE/im-serving" ;; esac; done
`;

const ST_MCP = `#!/usr/bin/env bun
const S = process.env.FAKE_STATE;
const fs = require("node:fs");
const pro = () => fs.existsSync(S + "/st-pro");
const status = () => (pro() ? { plan: "lifetime", state: "active" } : { plan: "free", state: "free" });
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
let buf = "";
for await (const chunk of process.stdin) {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") reply(m.id, { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake" } });
    else if (m.method === "tools/list") reply(m.id, { tools: [{ name: "license_status" }, ...(process.env.FAKE_ST_ACTIVATE ? [{ name: "activate_license" }] : [])] });
    else if (m.method === "tools/call" && m.params.name === "license_status") reply(m.id, { content: [{ type: "text", text: JSON.stringify(status()) }] });
    else if (m.method === "tools/call" && m.params.name === "activate_license") {
      if (m.params.arguments.license_key === "${GOOD_KEY}") { fs.writeFileSync(S + "/st-pro", ""); reply(m.id, { content: [{ type: "text", text: JSON.stringify(status()) }] }); }
      else reply(m.id, { isError: true, content: [{ type: "text", text: "key " + m.params.arguments.license_key + " invalid" }] });
    }
  }
}
`;

interface World {
  root: string;
  state: string;
  repo: string;
  apps: string;
  deps: ToolDeps;
  fetched: string[];
}

function world(
  platform: NodeJS.Platform,
  opts: { launchd?: boolean; macos?: string; dmgSha?: string; env?: Record<string, string> } = {},
): World {
  const root = mkdtempSync(join(tmpdir(), "kit-tools-test-"));
  roots.push(root);
  const [bin, state, home, repo, apps] = ["bin", "state", "home", "repo", "apps"].map((d) => join(root, d));
  for (const d of [bin, state, home, repo, apps]) mkdirSync(d as string, { recursive: true });
  sh(join(state as string, "im-server"), IM_FAKE);
  writeFileSync(join(state as string, "st-mcp"), ST_MCP);
  chmodSync(join(state as string, "st-mcp"), 0o755);
  // claude: `mcp get <name>` / `mcp add --scope <s> <name> -- <cmd...>` against a registry file, cwd recorded.
  sh(
    join(bin as string, "claude"),
    `R="$FAKE_STATE/claude-mcp"; touch "$R"
[ "$1" = mcp ] || exit 2
case "$2" in
  get) grep -q "^$3 " "$R" ;;
  add) shift 2; scope=""; [ "$1" = --scope ] && { scope="$2"; shift 2; }; name="$1"; shift 2; echo "$name $scope $PWD $*" >> "$R" ;;
  *) exit 2 ;;
esac`,
  );
  sh(join(bin as string, "codex"), "exit 0");
  sh(join(bin as string, "sw_vers"), `echo "${opts.macos ?? "26.1"}"`);
  sh(join(bin as string, "open"), `echo "$@" >> "$FAKE_STATE/opened"`);
  sh(
    join(bin as string, "hdiutil"),
    `if [ "$1" = attach ]; then mnt="$5"; mkdir -p "$mnt/ShowTake.app/Contents/MacOS"; cp "$FAKE_STATE/st-mcp" "$mnt/ShowTake.app/Contents/MacOS/showtake-mcp"; else echo detached >> "$FAKE_STATE/detached"; fi`,
  );
  sh(join(bin as string, "spctl"), `echo "$3: accepted"; echo "source=Notarized Developer ID"`);
  sh(join(bin as string, "ditto"), `cp -R "$1" "$2"`);
  const dmg = new TextEncoder().encode("fake disk image");
  const sha = new Bun.CryptoHasher("sha256").update(dmg).digest("hex");
  const fetched: string[] = [];
  const env = {
    PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    HOME: home,
    FAKE_STATE: state,
    ...opts.env,
  } as Record<string, string>;
  const deps: ToolDeps = {
    platform,
    env,
    home: home as string,
    cwd: repo as string,
    appsDir: apps as string,
    run: (argv, o) => spawnRun(argv, { ...o, inherit: false }, env),
    fetch: async (url) => {
      fetched.push(url);
      if (url.startsWith("https://indiemarketer.app/install.sh"))
        return new Response(
          platform === "darwin" && !opts.launchd ? "#!/bin/sh\n# linux only, --systemd\nexit 1\n" : installer(true),
        );
      if (url.startsWith("https://api.showtake.app/download/latest.json"))
        return Response.json({
          version: "1.10.7",
          url: "https://downloads.showtake.app/1.10.7/36/ShowTake_1.10.7_36.dmg",
          sha256: opts.dmgSha ?? sha,
        });
      if (url.startsWith("https://downloads.showtake.app/")) return new Response(dmg);
      return new Response("not found", { status: 404 });
    },
    tmp: () => mkdtempSync(join(root, "tmp-")),
  };
  return { root, state: state as string, repo: repo as string, apps: apps as string, deps, fetched };
}

async function kit(w: World, argv: string[]) {
  const args = parseArgs(["tools", ...argv]);
  const ctx: Ctx = {
    args,
    json: true,
    yes: false,
    dryRun: argv.includes("--dry-run"),
    offline: false,
    print: () => {},
  };
  const r = await tools(ctx, w.deps);
  return { ...r, text: JSON.stringify(r) };
}
const stepOf = (r: { data: Record<string, unknown> }, id: string) =>
  (r.data.steps as { id: string; status: string; detail: string }[]).find((s) => s.id === id);

test("list: what each tool is and whether it runs here", async () => {
  const w = world("linux");
  const r = await kit(w, ["list"]);
  expect(r.status).toBe("ok");
  const rows = r.data.tools as { name: string; supported: boolean; installed: boolean }[];
  expect(rows.map((t) => [t.name, t.supported, t.installed])).toEqual([
    ["indiemarketer", true, false],
    ["showtake", false, false],
  ]);
});

test("indiemarketer on Linux: installs with --systemd, registers MCP, leaves the human steps; a re-run changes nothing", async () => {
  const w = world("linux");
  const r = await kit(w, ["add", "indiemarketer", "--agent", "all"]);
  expect(r.status).toBe("action_required");
  expect(r.code).toBe(0);
  expect(readFileSync(join(w.state, "installer-args"), "utf8").trim()).toBe("--systemd");
  expect(stepOf(r, "install")?.status).toBe("done");
  expect(stepOf(r, "init")?.status).toBe("done");
  expect(stepOf(r, "licence")?.status).toBe("human");
  expect(stepOf(r, "mcp-claude")?.status).toBe("done");
  expect(stepOf(r, "mcp-codex")?.status).toBe("done");
  expect(stepOf(r, "connect-accounts")?.status).toBe("human");
  const claude = readFileSync(join(w.state, "claude-mcp"), "utf8");
  expect(claude).toContain(`indiemarketer project ${w.repo} ${w.deps.home}/.local/bin/indiemarketer-server mcp`);
  const toml = join(w.deps.home, ".codex", "config.toml");
  expect(readFileSync(toml, "utf8")).toContain("[mcp_servers.indiemarketer]");

  const again = await kit(w, ["add", "indiemarketer", "--agent", "all"]);
  expect(stepOf(again, "install")?.status).toBe("skipped");
  expect(stepOf(again, "mcp-claude")?.status).toBe("skipped");
  expect(stepOf(again, "mcp-codex")?.status).toBe("skipped");
  expect(readFileSync(toml, "utf8").match(/mcp_servers\.indiemarketer/g)?.length).toBe(1);
  expect(readFileSync(join(w.state, "claude-mcp"), "utf8").trim().split("\n").length).toBe(1);
  expect(w.fetched.filter((u) => u.includes("install.sh")).length).toBe(1);
  expect(readdirTmp(w)).toEqual([]);
});

const readdirTmp = (w: World) => Array.from(new Bun.Glob("tmp-*").scanSync({ cwd: w.root, onlyFiles: false }));

test("indiemarketer: the licence key from the environment activates once and never reaches the output", async () => {
  const w = world("linux", { env: { INDIEMARKETER_LICENSE_KEY: GOOD_KEY } });
  const r = await kit(w, ["add", "indiemarketer", "--agent", "claude"]);
  expect(stepOf(r, "licence")?.status).toBe("done");
  expect(r.text).not.toContain(GOOD_KEY);
  const again = await kit(w, ["add", "indiemarketer", "--agent", "claude"]);
  expect(stepOf(again, "licence")?.status).toBe("skipped");

  const bad = world("linux");
  const wrong = await kit(bad, ["add", "indiemarketer", "--agent", "none", "--key", "WRONG-KEY-123"]);
  expect(wrong.status).toBe("error");
  expect(stepOf(wrong, "licence")?.status).toBe("failed");
  expect(wrong.text).not.toContain("WRONG-KEY-123");
  expect(stepOf(wrong, "licence")?.detail).toContain("***");
});

test("indiemarketer --no-service: the installer gets no service option", async () => {
  const w = world("linux");
  await kit(w, ["add", "indiemarketer", "--agent", "none", "--no-service"]);
  expect(readFileSync(join(w.state, "installer-args"), "utf8").trim()).toBe("");
});

test("indiemarketer on macOS: a clear failure while the installer has no --launchd; --launchd once it has", async () => {
  const before = world("darwin");
  const r = await kit(before, ["add", "indiemarketer", "--agent", "none"]);
  expect(r.status).toBe("error");
  expect(r.reason).toContain("does not support macOS yet");
  expect(existsSync(join(before.state, "installer-args"))).toBe(false);

  const after = world("darwin", { launchd: true });
  const ok = await kit(after, ["add", "indiemarketer", "--agent", "none"]);
  expect(stepOf(ok, "install")?.status).toBe("done");
  expect(readFileSync(join(after.state, "installer-args"), "utf8").trim()).toBe("--launchd");
});

test("indiemarketer on Windows: a person sets up WSL first", async () => {
  const r = await kit(world("win32"), ["add", "indiemarketer"]);
  expect(r.status).toBe("action_required");
  expect(r.code).toBe(3);
  expect(r.reason).toContain("WSL");
});

test("indiemarketer doctor: pass/fail per check with a fix; one connected account makes it green", async () => {
  const w = world("linux", { env: { INDIEMARKETER_LICENSE_KEY: GOOD_KEY } });
  await kit(w, ["add", "indiemarketer", "--agent", "claude"]);
  const red = await kit(w, ["doctor", "indiemarketer"]);
  expect(red.code).toBe(5);
  const checks = (red.data.tools as { checks: { id: string; status: string; fix?: string }[] }[])[0]?.checks ?? [];
  expect(checks.map((c) => [c.id, c.status])).toEqual([
    ["binary", "pass"],
    ["server", "pass"],
    ["licence", "pass"],
    ["mcp", "pass"],
    ["accounts", "fail"],
  ]);
  expect(checks.find((c) => c.id === "accounts")?.fix).toContain("connect-accounts.md");
  writeFileSync(
    join(w.state, "im-accounts.json"),
    JSON.stringify([
      { network: "x", status: "connected" },
      { network: "tiktok", status: "not_connected" },
    ]),
  );
  const green = await kit(w, ["doctor", "indiemarketer"]);
  expect(green.status).toBe("ok");
});

test("doctor without a name lists tools that are not installed instead of failing", async () => {
  const r = await kit(world("linux"), ["doctor"]);
  expect(r.status).toBe("ok");
  expect((r.data.tools as { installed: boolean }[]).map((t) => t.installed)).toEqual([false, false]);
});

test("showtake off macOS 26: skipped with the reason, doctor skips too", async () => {
  const linux = await kit(world("linux"), ["add", "showtake"]);
  expect([linux.status, linux.code]).toEqual(["ok", 0]);
  expect(linux.data.why).toContain("only on macOS 26");
  const old = await kit(world("darwin", { macos: "15.5" }), ["add", "showtake"]);
  expect(old.data.why).toContain("this Mac: 15.5");
  const doc = await kit(world("linux"), ["doctor", "showtake"]);
  expect(doc.status).toBe("ok");
});

test("showtake on macOS 26: verified download, MCP for the agent, permissions for the human, key over MCP; doctor green", async () => {
  const w = world("darwin", { env: { FAKE_ST_ACTIVATE: "1", SHOWTAKE_LICENSE_KEY: GOOD_KEY } });
  const r = await kit(w, ["add", "showtake", "--agent", "claude"]);
  expect(r.status).toBe("action_required");
  expect(stepOf(r, "install")?.status).toBe("done");
  expect(stepOf(r, "mcp-claude")?.status).toBe("done");
  expect(stepOf(r, "permissions")?.status).toBe("human");
  expect(stepOf(r, "licence")?.status).toBe("done");
  expect(r.text).not.toContain(GOOD_KEY);
  expect(readFileSync(join(w.state, "claude-mcp"), "utf8")).toContain(
    `showtake user ${w.repo} ${w.apps}/ShowTake.app/Contents/MacOS/showtake-mcp`,
  );
  expect(readFileSync(join(w.state, "detached"), "utf8")).toContain("detached");
  expect(readdirTmp(w)).toEqual([]);
  const doc = await kit(w, ["doctor", "showtake"]);
  expect(doc.status).toBe("ok");
  const again = await kit(w, ["add", "showtake", "--agent", "claude"]);
  expect([stepOf(again, "install")?.status, stepOf(again, "licence")?.status]).toEqual(["skipped", "skipped"]);
});

test("showtake: a checksum mismatch installs nothing", async () => {
  const w = world("darwin", { dmgSha: "0".repeat(64) });
  const r = await kit(w, ["add", "showtake", "--agent", "none"]);
  expect(r.status).toBe("error");
  expect(r.reason).toContain("checksum mismatch");
  expect(existsSync(join(w.apps, "ShowTake.app"))).toBe(false);
});

test("showtake: a build without activation over MCP leaves the in-app step; doctor says not Pro", async () => {
  const w = world("darwin", { env: { SHOWTAKE_LICENSE_KEY: GOOD_KEY } });
  const r = await kit(w, ["add", "showtake", "--agent", "codex"]);
  expect(stepOf(r, "licence")?.status).toBe("human");
  expect(stepOf(r, "licence")?.detail).toContain("Settings > License");
  const doc = await kit(w, ["doctor", "showtake"]);
  expect(doc.code).toBe(5);
  const licence = (doc.data.tools as { checks: { id: string; status: string }[] }[])[0]?.checks.find(
    (c) => c.id === "licence",
  );
  expect(licence?.status).toBe("fail");
});

test("unknown tool and usage errors", async () => {
  const w = world("linux");
  await expect(kit(w, ["add", "nope"])).rejects.toThrow('unknown tool "nope"');
  await expect(kit(w, ["frobnicate"])).rejects.toThrow("usage: kit tools");
});
