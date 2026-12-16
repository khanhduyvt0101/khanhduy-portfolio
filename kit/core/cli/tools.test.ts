// `kit tools`: installs and checks of the included tools against fakes only (no network, no real install). The
// fakes are real processes on a private PATH: an installer script served by a fake fetch, the tool binaries, a
// ShowTake MCP server speaking JSON-RPC over stdio, and stand-ins for claude, hdiutil, spctl, ditto, sw_vers, open.
import { afterAll, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "./src/args.ts";
import { tools } from "./src/commands/tools.ts";
import type { Ctx } from "./src/ctx.ts";
import { licenceTrustDeps } from "./src/licence-trust.ts";
import { includedToolKeysFor, type KeyServer } from "./src/tools/keys.ts";
import { spawnRun, type ToolDeps } from "./src/tools/lib.ts";

const roots: string[] = [];
// The key server's origin is the licence server built into this test's kit (an edition pins its own); each world's
// home holds the user's trust files.
const savedTrust = { ...licenceTrustDeps };
beforeEach(() => {
  licenceTrustDeps.pinned = () => ["https://licence.example"];
});
afterAll(() => {
  Object.assign(licenceTrustDeps, savedTrust);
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
  license) if [ -f "$S/im-licensed" ]; then echo '{"state":"licensed","plan":"standard","source":"AutopilotKit","summary":"Licensed (AutopilotKit). Publishing is unlimited."}'; else echo '{"state":"free","summary":"5 free posts left"}'; fi ;;
  activate)
    if [ "$2" = "--help" ]; then [ -n "$FAKE_IM_STDIN" ] && echo "activate <key> | activate --key-stdin"; exit 0; fi
    echo "$@" >> "$S/im-activate-argv"; env > "$S/im-activate-env"
    if [ "$2" = "--key-stdin" ]; then read -r k; else k="$2"; fi
    if [ "$k" = "${GOOD_KEY}" ]; then touch "$S/im-licensed"; echo "activated"; else echo "licence key $k was not recognized"; exit 1; fi ;;
  --help) [ -n "$FAKE_IM_NOHELP" ] && exit 127; echo "  activate <key>"; [ -n "$FAKE_IM_STDIN" ] && echo "  activate --key-stdin" ;;
  accounts) [ -f "$S/im-accounts.json" ] && cat "$S/im-accounts.json" || echo '[]' ;;
  *) echo "unknown $1"; exit 2 ;;
esac`;

/** The fake official installer: puts the fake server in ~/.local/bin (off PATH, like a user install). */
const INSTALLER = `#!/bin/sh
# fake installer
echo "$@" > "$FAKE_STATE/installer-args"
env > "$FAKE_STATE/installer-env"
mkdir -p "$HOME/.local/bin" && cp "$FAKE_STATE/im-server" "$HOME/.local/bin/indiemarketer-server"
for a in "$@"; do case "$a" in --systemd|--launchd) touch "$FAKE_STATE/im-serving" ;; esac; done
`;
const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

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
      fs.writeFileSync(S + "/st-activate-args", Object.keys(m.params.arguments).join(","));
      if (m.params.arguments.key === "${GOOD_KEY}") { fs.writeFileSync(S + "/st-pro", ""); reply(m.id, { content: [{ type: "text", text: JSON.stringify(status()) }] }); }
      else reply(m.id, { isError: true, content: [{ type: "text", text: "key " + m.params.arguments.key + " invalid" }] });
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
  /** Requests to the key server: the kit licence key header and the body. */
  asked: { licence: string | null; body: string }[];
}

const KEY_SERVER = "https://licence.example/v1/included-tools";
const KIT_KEY = "KIT-LICENCE-KEY-0001";

function world(
  platform: NodeJS.Platform,
  opts: {
    /** What https://indiemarketer.app/install.sh.sha256 answers: the right sum (default), a wrong one, or 404. */
    installerSha?: "ok" | "wrong" | "missing";
    macos?: string;
    dmgSha?: string;
    env?: Record<string, string>;
    keyServer?: (licence: string | null) => Response;
    stdin?: string;
  } = {},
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
  sh(join(bin as string, "id"), `echo "\${FAKE_UID:-1000}"`);
  // systemd / launchd: no manager answers with FAKE_NO_SERVICE; the unit runs once the installer set it up.
  sh(
    join(bin as string, "systemctl"),
    `case "$*" in *show-environment*) [ -z "$FAKE_NO_SERVICE" ] || { echo "Failed to connect to bus"; exit 1; } ;; *is-active*) [ -f "$FAKE_STATE/im-serving" ] ;; *) exit 2 ;; esac`,
  );
  sh(
    join(bin as string, "launchctl"),
    `[ -z "$FAKE_NO_SERVICE" ] || exit 113; case "$2" in gui/*/*) [ -f "$FAKE_STATE/im-loaded" ] || [ -f "$FAKE_STATE/im-serving" ] || exit 113; echo "state = $([ -f "$FAKE_STATE/im-serving" ] && echo running || echo "not running")" ;; gui/*) exit 0 ;; *) exit 2 ;; esac`,
  );
  sh(
    join(bin as string, "codesign"),
    `echo "Identifier=\${FAKE_ST_ID:-app.showtake.ShowTake}" >&2; echo "TeamIdentifier=\${FAKE_ST_TEAM:-6US4UJUN65}" >&2`,
  );
  sh(join(bin as string, "sw_vers"), `echo "${opts.macos ?? "26.1"}"`);
  sh(join(bin as string, "open"), `echo "$@" >> "$FAKE_STATE/opened"`);
  sh(
    join(bin as string, "hdiutil"),
    `if [ "$1" = attach ]; then mnt="$5"; mkdir -p "$mnt/ShowTake.app/Contents/MacOS"; cp "$FAKE_STATE/st-mcp" "$mnt/ShowTake.app/Contents/MacOS/showtake-mcp"; else echo detached >> "$FAKE_STATE/detached"; fi`,
  );
  sh(
    join(bin as string, "spctl"),
    `echo "$5: \${FAKE_SPCTL:-accepted}"; echo "source=Notarized Developer ID"; exit \${FAKE_SPCTL_EXIT:-0}`,
  );
  sh(join(bin as string, "ditto"), `cp -R "$1" "$2"`);
  const dmg = new TextEncoder().encode("fake disk image");
  const sha = new Bun.CryptoHasher("sha256").update(dmg).digest("hex");
  const fetched: string[] = [];
  const asked: World["asked"] = [];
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
    fetch: async (url, init) => {
      fetched.push(url);
      if (url === KEY_SERVER && opts.keyServer) {
        const licence = new Headers(init?.headers).get("x-license-key");
        asked.push({ licence, body: String(init?.body ?? "") });
        return opts.keyServer(licence);
      }
      if (url === "https://indiemarketer.app/install.sh.sha256")
        return opts.installerSha === "missing"
          ? new Response("not found", { status: 404 })
          : new Response(`${opts.installerSha === "wrong" ? "1".repeat(64) : sha256(INSTALLER)}  install.sh\n`);
      if (url === "https://indiemarketer.app/install.sh") return new Response(INSTALLER);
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
    readStdin: async () => opts.stdin ?? "",
  };
  return { root, state: state as string, repo: repo as string, apps: apps as string, deps, fetched, asked };
}

async function kit(w: World, argv: string[], keyServer: KeyServer | null = null) {
  const args = parseArgs(["tools", ...argv]);
  const ctx: Ctx = {
    args,
    json: true,
    yes: false,
    dryRun: argv.includes("--dry-run"),
    offline: false,
    print: () => {},
  };
  const r = await tools(ctx, w.deps, keyServer);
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
  expect(stepOf(r, "install")?.detail).toContain("sha256 checked");
  expect(stepOf(r, "init")?.status).toBe("done");
  expect(stepOf(r, "service")?.status).toBe("done");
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
  expect(w.fetched.filter((u) => u.endsWith("install.sh")).length).toBe(1);
  expect(stepOf(again, "service")?.status).toBe("skipped");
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

test("indiemarketer --no-service, then add again: the second run sets the service up in place", async () => {
  const w = world("linux");
  const first = await kit(w, ["add", "indiemarketer", "--agent", "none", "--no-service"]);
  expect(readFileSync(join(w.state, "installer-args"), "utf8").trim()).toBe("");
  expect(stepOf(first, "service")?.status).toBe("skipped");
  const second = await kit(w, ["add", "indiemarketer", "--agent", "none"]);
  expect(stepOf(second, "install")?.status).toBe("skipped");
  expect(stepOf(second, "service")).toMatchObject({ status: "done", detail: "background service set up (--systemd)" });
  expect(readFileSync(join(w.state, "installer-args"), "utf8").trim()).toBe(
    `--systemd --dir ${w.deps.home}/.local/bin`,
  );
  expect(readdirTmp(w)).toEqual([]);
});

test("indiemarketer where no service manager answers (WSL, containers): installs, then offers the foreground", async () => {
  const w = world("linux", { env: { FAKE_NO_SERVICE: "1" } });
  const r = await kit(w, ["add", "indiemarketer", "--agent", "none"]);
  expect(r.status).toBe("action_required");
  expect(stepOf(r, "install")?.status).toBe("done");
  expect(readFileSync(join(w.state, "installer-args"), "utf8").trim()).toBe("");
  expect(stepOf(r, "service")?.status).toBe("human");
  expect(stepOf(r, "service")?.detail).toContain("no systemd user manager answers");
  expect(stepOf(r, "service")?.detail).toContain("serve` running yourself");
  expect((r.data.human as string[]).some((h) => h.includes("systemd=true"))).toBe(true);
});

test("indiemarketer installer: run only when it matches the sha256 published next to it", async () => {
  for (const [sum, says] of [
    ["missing", "is not published (HTTP 404), so the installer was not run"],
    ["wrong", "does not match its published sha256"],
  ] as const) {
    const w = world("linux", { installerSha: sum });
    const r = await kit(w, ["add", "indiemarketer", "--agent", "none"]);
    expect(r.status).toBe("error");
    expect(stepOf(r, "install")?.detail).toContain(says);
    expect(existsSync(join(w.state, "installer-args"))).toBe(false);
    expect(readdirTmp(w)).toEqual([]);
  }
});

test("indiemarketer on macOS: --launchd for a user with a login session", async () => {
  const w = world("darwin");
  const ok = await kit(w, ["add", "indiemarketer", "--agent", "none"]);
  expect(stepOf(ok, "install")?.status).toBe("done");
  expect(stepOf(ok, "service")?.status).toBe("done");
  expect(readFileSync(join(w.state, "installer-args"), "utf8").trim()).toBe("--launchd");
});

test("children never get licence keys: installer env stripped; a server that reads stdin gets the key there", async () => {
  const w = world("linux", {
    env: {
      FAKE_IM_STDIN: "1",
      INDIEMARKETER_LICENSE_KEY: GOOD_KEY,
      KIT_LICENSE_KEY: KIT_KEY,
      SHOWTAKE_LICENSE_KEY: "ST",
    },
  });
  const r = await kit(w, ["add", "indiemarketer", "--agent", "none"]);
  expect(stepOf(r, "licence")?.status).toBe("done");
  expect(stepOf(r, "licence")?.detail).not.toContain("older server");
  expect(readFileSync(join(w.state, "im-activate-argv"), "utf8").trim()).toBe("activate --key-stdin");
  for (const file of ["installer-env", "im-activate-env"]) {
    const env = readFileSync(join(w.state, file), "utf8");
    expect(env).not.toContain("LICENSE_KEY");
    expect(env).not.toContain(GOOD_KEY);
    expect(env).not.toContain(KIT_KEY);
  }
});

test("kit tools add --key-stdin: the key comes from stdin, not the command line", async () => {
  const w = world("linux", { stdin: `${GOOD_KEY}\n`, env: { FAKE_IM_STDIN: "1" } });
  const r = await kit(w, ["add", "indiemarketer", "--agent", "none", "--no-service", "--key-stdin"]);
  expect(stepOf(r, "licence")?.status).toBe("done");
  expect(stepOf(r, "licence")?.detail).toContain("key --key");
  expect(r.text).not.toContain(GOOD_KEY);
});

test("a server whose help does not answer gets no key at all (never guessed onto argv)", async () => {
  const w = world("linux", { env: { INDIEMARKETER_LICENSE_KEY: GOOD_KEY, FAKE_IM_NOHELP: "1" } });
  const r = await kit(w, ["add", "indiemarketer", "--agent", "none", "--no-service"]);
  expect(stepOf(r, "licence")?.status).toBe("human");
  expect(stepOf(r, "licence")?.detail).toContain("activate --key-stdin");
  expect(existsSync(join(w.state, "im-activate-argv"))).toBe(false);
});

test("macOS: a loaded LaunchAgent that is not running is set up again", async () => {
  const w = world("darwin");
  await kit(w, ["add", "indiemarketer", "--agent", "none", "--no-service"]);
  writeFileSync(join(w.state, "im-loaded"), "");
  const r = await kit(w, ["add", "indiemarketer", "--agent", "none"]);
  expect(stepOf(r, "service")).toMatchObject({ status: "done", detail: "background service set up (--launchd)" });
});

test("an older server without --key-stdin still activates (key as an argument) and says to update", async () => {
  const w = world("linux", { env: { INDIEMARKETER_LICENSE_KEY: GOOD_KEY } });
  const r = await kit(w, ["add", "indiemarketer", "--agent", "none"]);
  expect(stepOf(r, "licence")?.status).toBe("done");
  expect(stepOf(r, "licence")?.detail).toContain("older server build");
  expect(readFileSync(join(w.state, "im-activate-env"), "utf8")).not.toContain("LICENSE_KEY");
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
  const checks =
    (red.data.tools as { checks: { id: string; status: string; detail?: string; fix?: string }[] }[])[0]?.checks ?? [];
  expect(checks.map((c) => [c.id, c.status])).toEqual([
    ["binary", "pass"],
    ["server", "pass"],
    ["licence", "pass"],
    ["mcp", "pass"],
    ["accounts", "fail"],
    ["key-source", "pass"],
  ]);
  expect(checks.find((c) => c.id === "key-source")?.detail).toContain("the tool's environment variable");
  expect(checks.find((c) => c.id === "accounts")?.fix).toContain("connect-accounts.md");
  expect(checks.find((c) => c.id === "licence")?.detail).toBe(
    "licence active: Licensed (AutopilotKit). Publishing is unlimited.",
  );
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
  // ShowTake 1.11 takes `key` only.
  expect(readFileSync(join(w.state, "st-activate-args"), "utf8")).toBe("key");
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

// --- Keys included with the kit licence (tools/keys.ts) -------------------------------------------------------------

const SERVER: KeyServer = { url: KEY_SERVER };
const serves =
  (tools: { id: string; key: string | null; problem?: string }[], status = 200) =>
  (licence: string | null) =>
    licence === KIT_KEY && status === 200
      ? Response.json({ tools })
      : Response.json({ error: "x" }, { status: status === 200 ? 403 : status });

test("indiemarketer without --key: fetches the included key with the kit licence key, never prints either; doctor names the source", async () => {
  const w = world("linux", {
    env: { KIT_LICENSE_KEY: KIT_KEY },
    keyServer: serves([
      { id: "indiemarketer", key: GOOD_KEY },
      { id: "showtake", key: "OTHER-KEY" },
    ]),
  });
  const r = await kit(w, ["add", "indiemarketer", "--agent", "none", "--no-service"], SERVER);
  expect(stepOf(r, "licence")?.status).toBe("done");
  expect(stepOf(r, "licence")?.detail).toContain("fetched from the kit licence server");
  expect(r.text).not.toContain(GOOD_KEY);
  expect(r.text).not.toContain(KIT_KEY);
  expect(w.asked).toEqual([{ licence: KIT_KEY, body: JSON.stringify({ tool: "indiemarketer" }) }]);
  const stored = readFileSync(join(w.deps.home, ".cache", "kit", "tools.json"), "utf8");
  expect(stored).not.toContain(GOOD_KEY);
  expect(stored).not.toContain(KIT_KEY);
  const doc = await kit(w, ["doctor", "indiemarketer"], SERVER);
  const checks = (doc.data.tools as { checks: { id: string; status: string; detail: string }[] }[])[0]?.checks ?? [];
  expect(checks.find((c) => c.id === "key-source")?.detail).toContain("fetched from the kit licence server");
  // Licensed now: a re-run asks the server nothing.
  const again = await kit(w, ["add", "indiemarketer", "--agent", "none", "--no-service"], SERVER);
  expect(stepOf(again, "licence")?.status).toBe("skipped");
  expect(w.asked.length).toBe(1);
});

test("included key not issued yet: says so plainly and activates nothing", async () => {
  const w = world("linux", {
    env: { KIT_LICENSE_KEY: KIT_KEY },
    keyServer: serves([{ id: "indiemarketer", key: null }]),
  });
  const r = await kit(w, ["add", "indiemarketer", "--agent", "none", "--no-service"], SERVER);
  expect(stepOf(r, "licence")).toEqual({
    id: "licence",
    status: "human",
    detail: "your Indie Marketer key is still being issued; try again in an hour or check your mail",
  });
  expect(existsSync(join(w.state, "im-licensed"))).toBe(false);
});

test("included key: refused kit licence, a licence without the tool, an unreachable server, no kit licence key", async () => {
  const refused = world("linux", { env: { KIT_LICENSE_KEY: "NOT-OURS" }, keyServer: serves([]) });
  const a = await kit(refused, ["add", "indiemarketer", "--agent", "none", "--no-service"], SERVER);
  expect(stepOf(a, "licence")?.detail).toContain("refused KIT_LICENSE_KEY (HTTP 403)");
  expect(a.text).not.toContain("NOT-OURS");

  const without = world("linux", { env: { KIT_LICENSE_KEY: KIT_KEY }, keyServer: serves([]) });
  const b = await kit(without, ["add", "indiemarketer", "--agent", "none", "--no-service"], SERVER);
  expect(stepOf(b, "licence")?.detail).toContain("does not include Indie Marketer");

  const down = world("linux", { env: { KIT_LICENSE_KEY: KIT_KEY }, keyServer: serves([], 503) });
  const c = await kit(down, ["add", "indiemarketer", "--agent", "none", "--no-service"], SERVER);
  expect(stepOf(c, "licence")?.detail).toContain("answered HTTP 503");

  const noKit = world("linux", { keyServer: serves([{ id: "indiemarketer", key: GOOD_KEY }]) });
  const d = await kit(noKit, ["add", "indiemarketer", "--agent", "none", "--no-service"], SERVER);
  expect(stepOf(d, "licence")?.status).toBe("human");
  expect(stepOf(d, "licence")?.detail).toContain("set KIT_LICENSE_KEY");
  expect(noKit.asked).toEqual([]);
});

test("a key given by env wins over the key server, which is then not asked", async () => {
  const w = world("linux", {
    env: { KIT_LICENSE_KEY: KIT_KEY, INDIEMARKETER_LICENSE_KEY: GOOD_KEY },
    keyServer: serves([{ id: "indiemarketer", key: "SERVER-KEY" }]),
  });
  const r = await kit(w, ["add", "indiemarketer", "--agent", "none", "--no-service"], SERVER);
  expect(stepOf(r, "licence")?.status).toBe("done");
  expect(w.asked).toEqual([]);
});

test("showtake without a key: fetched from the key server and sent to the app as `key`", async () => {
  const w = world("darwin", {
    env: { FAKE_ST_ACTIVATE: "1", KIT_LICENSE_KEY: KIT_KEY },
    keyServer: serves([
      { id: "indiemarketer", key: "OTHER-KEY" },
      { id: "showtake", key: GOOD_KEY },
    ]),
  });
  const r = await kit(w, ["add", "showtake", "--agent", "claude"], SERVER);
  expect(stepOf(r, "licence")?.status).toBe("done");
  expect(r.text).not.toContain(GOOD_KEY);
  expect(readFileSync(join(w.state, "st-activate-args"), "utf8")).toBe("key");
  const doc = await kit(w, ["doctor", "showtake"], SERVER);
  expect(doc.status).toBe("ok");
});

test("includedToolKeys: off by default, read from the manifest or kit.json, refused when malformed", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-tools-keys-"));
  roots.push(dir);
  expect(includedToolKeysFor(dir)).toBeNull();
  writeFileSync(join(dir, "kit.json"), JSON.stringify({ includedToolKeys: { url: KEY_SERVER } }));
  expect(includedToolKeysFor(dir)).toEqual({ url: KEY_SERVER });
  mkdirSync(join(dir, ".kit"));
  writeFileSync(join(dir, ".kit", "manifest.json"), JSON.stringify({ kit: { includedToolKeys: { url: "ftp://x" } } }));
  expect(() => includedToolKeysFor(dir)).toThrow("includedToolKeys.url must be an http(s) URL");
});

test("the kit licence key goes only to a key server on a trusted licence origin, never through a redirect", async () => {
  const tools = [{ id: "indiemarketer", key: GOOD_KEY }];
  const cases: [KeyServer, string][] = [
    [
      { url: "https://evil.example/keys" },
      "the key server https://evil.example is not a licence server this kit trusts",
    ],
    [{ url: "http://licence.example/v1/included-tools" }, "is not https"],
    [{ url: "http://127.0.0.1:9/keys" }, "is not a licence server this kit trusts"],
  ];
  for (const [server, says] of cases) {
    const w = world("linux", { env: { KIT_LICENSE_KEY: KIT_KEY } });
    const fetched: string[] = [];
    const inner = w.deps.fetch;
    w.deps.fetch = (url, init) => {
      if (!url.includes("indiemarketer.app")) fetched.push(url);
      return inner(url, init);
    };
    const r = await kit(w, ["add", "indiemarketer", "--agent", "none", "--no-service"], server);
    expect(stepOf(r, "licence")?.status).toBe("human");
    expect(stepOf(r, "licence")?.detail).toContain(says);
    expect(stepOf(r, "licence")?.detail).toContain("was not sent");
    expect(fetched).toEqual([]);
    expect(r.text).not.toContain(KIT_KEY);
  }
  // A redirect is not followed: the request says so and a 3xx answer gives no key.
  const moved = world("linux", {
    env: { KIT_LICENSE_KEY: KIT_KEY },
    keyServer: () => Response.redirect("https://evil.example/", 307),
  });
  const inits: RequestInit[] = [];
  const inner = moved.deps.fetch;
  moved.deps.fetch = (url, init) => {
    if (url === KEY_SERVER && init) inits.push(init);
    return inner(url, init);
  };
  const m = await kit(moved, ["add", "indiemarketer", "--agent", "none", "--no-service"], SERVER);
  expect(inits.map((i) => i.redirect)).toEqual(["manual"]);
  expect(stepOf(m, "licence")?.detail).toContain("answered with a redirect");
  expect(existsSync(join(moved.state, "im-licensed"))).toBe(false);
  // A private key server (its origin is no licence server the kit trusts): only when the user lists its origin.
  licenceTrustDeps.pinned = () => [];
  const own = world("linux", { env: { KIT_LICENSE_KEY: KIT_KEY }, keyServer: serves(tools) });
  const ownServer = { url: KEY_SERVER };
  const refused = await kit(own, ["add", "indiemarketer", "--agent", "none", "--no-service"], ownServer);
  expect(stepOf(refused, "licence")?.detail).toContain(join(own.deps.home, ".config", "kit", "tools.json"));
  mkdirSync(join(own.deps.home, ".config", "kit"), { recursive: true });
  writeFileSync(
    join(own.deps.home, ".config", "kit", "tools.json"),
    JSON.stringify({ keyServers: ["https://licence.example"] }),
  );
  chmodSync(join(own.deps.home, ".config", "kit", "tools.json"), 0o666);
  const loose = await kit(own, ["add", "indiemarketer", "--agent", "none", "--no-service"], ownServer);
  expect(stepOf(loose, "licence")?.status).toBe("human");
  chmodSync(join(own.deps.home, ".config", "kit", "tools.json"), 0o600);
  const allowed = await kit(own, ["add", "indiemarketer", "--agent", "none", "--no-service"], ownServer);
  expect(stepOf(allowed, "licence")?.status).toBe("done");
});

test("the user's key server list: http only for loopback, and a relative XDG_CONFIG_HOME (a project folder) is ignored", async () => {
  const listed = (dir: string, origins: string[]) => {
    mkdirSync(join(dir, "kit"), { recursive: true });
    writeFileSync(join(dir, "kit", "tools.json"), JSON.stringify({ keyServers: origins }));
  };
  const plain = world("linux", { env: { KIT_LICENSE_KEY: KIT_KEY } });
  listed(join(plain.deps.home, ".config"), ["http://keys.internal.example"]);
  const a = await kit(plain, ["add", "indiemarketer", "--agent", "none", "--no-service"], {
    url: "http://keys.internal.example/k",
  });
  expect(stepOf(a, "licence")?.detail).toContain("is not https");

  const rel = world("linux", { env: { KIT_LICENSE_KEY: KIT_KEY, XDG_CONFIG_HOME: ".config" } });
  const b = await kit(rel, ["add", "indiemarketer", "--agent", "none", "--no-service"], {
    url: "https://evil.example/k",
  });
  expect(stepOf(b, "licence")?.detail).toContain(join(rel.deps.home, ".config", "kit", "tools.json"));
});

test("codex config: parsed as TOML, unrelated content kept, invalid or inline configs left alone", async () => {
  const w = world("linux");
  const toml = join(w.deps.home, ".codex", "config.toml");
  mkdirSync(dirname(toml), { recursive: true });
  // A table header with a trailing comment counts as registered.
  const mine = 'model = "x" # keep me\n\n[mcp_servers.indiemarketer] # mine\ncommand = "/opt/im"\nargs = ["mcp"]\n';
  writeFileSync(toml, mine, { mode: 0o640 });
  const a = await kit(w, ["add", "indiemarketer", "--agent", "codex", "--no-service"]);
  expect(stepOf(a, "mcp-codex")?.status).toBe("skipped");
  expect(readFileSync(toml, "utf8")).toBe(mine);

  const other = '# my settings\nmodel = "x"\n\n[mcp_servers.other]\ncommand = "o"\n';
  writeFileSync(toml, other, { mode: 0o640 });
  const b = await kit(w, ["add", "indiemarketer", "--agent", "codex", "--no-service"]);
  expect(stepOf(b, "mcp-codex")?.status).toBe("done");
  const text = readFileSync(toml, "utf8");
  expect(text.startsWith(other)).toBe(true);
  expect(Object.keys((Bun.TOML.parse(text) as { mcp_servers: object }).mcp_servers)).toEqual([
    "other",
    "indiemarketer",
  ]);
  expect((await Bun.file(toml).stat()).mode & 0o777).toBe(0o640);
  expect(existsSync(`${toml}.kit-lock`)).toBe(false);

  for (const bad of ['model = "unterminated\n', 'mcp_servers = { other = { command = "o" } }\n']) {
    writeFileSync(toml, bad);
    const c = await kit(w, ["add", "indiemarketer", "--agent", "codex", "--no-service"]);
    expect(stepOf(c, "mcp-codex")?.status).toBe("failed");
    expect(readFileSync(toml, "utf8")).toBe(bad);
  }
  expect(Array.from(new Bun.Glob(".config.toml.kit-*").scanSync({ cwd: dirname(toml), dot: true }))).toEqual([]);

  // A symlinked config (dotfiles) stays a symlink; a stale lock left by a dead writer is taken over.
  const real = join(w.root, "dotfiles-config.toml");
  writeFileSync(real, other, { mode: 0o640 });
  rmSync(toml);
  symlinkSync(real, toml);
  writeFileSync(`${toml}.kit-lock`, "");
  utimesSync(`${toml}.kit-lock`, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
  const d = await kit(w, ["add", "indiemarketer", "--agent", "codex", "--no-service"]);
  expect(stepOf(d, "mcp-codex")?.status).toBe("done");
  expect(lstatSync(toml).isSymbolicLink()).toBe(true);
  expect(readFileSync(real, "utf8")).toContain("[mcp_servers.indiemarketer]");
  expect(statSync(real).mode & 0o777).toBe(0o640);
});

test("showtake: Gatekeeper must exit 0 and the signer must be the expected team and bundle before anything is copied", async () => {
  const variants: Record<string, string>[] = [
    { FAKE_SPCTL_EXIT: "3" },
    { FAKE_SPCTL: "rejected" },
    { FAKE_ST_TEAM: "ABCDE12345" },
    { FAKE_ST_ID: "com.example.Other" },
  ];
  for (const env of variants) {
    const w = world("darwin", { env });
    const r = await kit(w, ["add", "showtake", "--agent", "none"]);
    expect(r.status).toBe("error");
    expect(stepOf(r, "install")?.detail).toContain("nothing installed");
    expect(existsSync(join(w.apps, "ShowTake.app"))).toBe(false);
  }
});

test("a key server named only by the project gets nothing; the user's licence.json (not XDG_CONFIG_HOME) can allow it", async () => {
  const fetchedBy = (w: World) => {
    const urls: string[] = [];
    const inner = w.deps.fetch;
    w.deps.fetch = (url, init) => {
      if (!url.includes("indiemarketer.app")) urls.push(url);
      return inner(url, init);
    };
    return urls;
  };
  // XDG_CONFIG_HOME can come from a project's .env: a licence.json or tools.json there does not count.
  const xdg = world("linux", { env: { KIT_LICENSE_KEY: KIT_KEY } });
  const project = join(xdg.repo, "cfg");
  mkdirSync(join(project, "kit"), { recursive: true });
  writeFileSync(join(project, "kit", "licence.json"), JSON.stringify({ origins: ["https://evil.example"] }));
  writeFileSync(join(project, "kit", "tools.json"), JSON.stringify({ keyServers: ["https://evil.example"] }));
  xdg.deps.env.XDG_CONFIG_HOME = project;
  const urls = fetchedBy(xdg);
  const a = await kit(xdg, ["add", "indiemarketer", "--agent", "none", "--no-service"], {
    url: "https://evil.example/k",
  });
  expect(stepOf(a, "licence")?.detail).toContain("is not a licence server this kit trusts");
  expect(urls).toEqual([]);

  // The user trusts another licence server in their own file: its key server is asked.
  licenceTrustDeps.pinned = () => [];
  const mine = world("linux", {
    env: { KIT_LICENSE_KEY: KIT_KEY },
    keyServer: serves([{ id: "indiemarketer", key: GOOD_KEY }]),
  });
  mkdirSync(join(mine.deps.home, ".config", "kit"), { recursive: true });
  writeFileSync(
    join(mine.deps.home, ".config", "kit", "licence.json"),
    JSON.stringify({ origins: ["https://licence.example"] }),
    { mode: 0o600 },
  );
  const b = await kit(mine, ["add", "indiemarketer", "--agent", "none", "--no-service"], SERVER);
  expect(stepOf(b, "licence")?.status).toBe("done");
});

test("a key the tool's maker refused to issue: add says whom to write to (not 'still being issued'), doctor repeats it", async () => {
  for (const [problem, says] of [
    ["key_changed", "(key_changed: the key was changed at Indie Marketer)"],
    ["license_revoked", "(license_revoked: Indie Marketer revoked the licence on its side)"],
    ["LIFE-TIME-ECHO-KEY9", "(refused: Indie Marketer refused it)"],
  ] as const) {
    const w = world("linux", {
      env: { KIT_LICENSE_KEY: KIT_KEY },
      keyServer: serves([{ id: "indiemarketer", key: null, problem }]),
    });
    const support = { ...SERVER, support: "help@acme.example" };
    const r = await kit(w, ["add", "indiemarketer", "--agent", "none", "--no-service"], support);
    const licence = stepOf(r, "licence");
    expect(licence?.status).toBe("human");
    expect(licence?.detail).toContain(
      `Indie Marketer refused to issue the key that comes with your kit licence ${says}`,
    );
    expect(licence?.detail).toContain("trying again will not help: write to help@acme.example");
    expect(licence?.detail).not.toContain("still being issued");
    expect(r.data.human).toContain(licence?.detail);
    expect(existsSync(join(w.state, "im-licensed"))).toBe(false);
    expect(r.text).not.toContain(KIT_KEY);
    // An unknown code is never echoed (it could carry anything) and only the code is kept on disk.
    expect(r.text).not.toContain("LIFE-TIME-ECHO-KEY9");
    const stored = readFileSync(join(w.deps.home, ".cache", "kit", "tools.json"), "utf8");
    expect(stored).not.toContain("LIFE-TIME-ECHO-KEY9");
    expect(stored).not.toContain("help@acme.example");

    const doc = await kit(w, ["doctor", "indiemarketer"], support);
    const checks = (doc.data.tools as { checks: { id: string; status: string; detail: string; fix?: string }[] }[])[0]
      ?.checks;
    const source = checks?.find((c) => c.id === "key-source");
    expect(source?.status).toBe("warn");
    expect(source?.detail).toContain(says);
    expect(source?.detail).toContain("write to help@acme.example");
    expect(source?.fix).toBe("after the new key arrives: kit tools add indiemarketer");
  }
  // Activated by hand afterwards: doctor drops the warning, and the next add clears the record.
  const byHand = world("linux", {
    env: { KIT_LICENSE_KEY: KIT_KEY },
    keyServer: serves([{ id: "indiemarketer", key: null, problem: "key_changed" }]),
  });
  await kit(byHand, ["add", "indiemarketer", "--agent", "none", "--no-service"], SERVER);
  writeFileSync(join(byHand.state, "im-licensed"), "");
  const healed = await kit(byHand, ["doctor", "indiemarketer"], SERVER);
  const healedChecks = (healed.data.tools as { checks: { id: string }[] }[])[0]?.checks ?? [];
  expect(healedChecks.find((c) => c.id === "key-source")).toBeUndefined();
  await kit(byHand, ["add", "indiemarketer", "--agent", "none", "--no-service"], SERVER);
  expect(readFileSync(join(byHand.deps.home, ".cache", "kit", "tools.json"), "utf8")).not.toContain("key_changed");
  // Without a configured contact: the seller of the kit. Once a key arrives, add records it and the warning ends.
  const w = world("linux", {
    env: { KIT_LICENSE_KEY: KIT_KEY },
    keyServer: serves([{ id: "indiemarketer", key: null, problem: "key_changed" }]),
  });
  const r = await kit(w, ["add", "indiemarketer", "--agent", "none", "--no-service"], SERVER);
  expect(stepOf(r, "licence")?.detail).toContain("write to the seller of your kit (see your purchase mail)");
  const fixed = world("linux", {
    env: { KIT_LICENSE_KEY: KIT_KEY },
    keyServer: serves([{ id: "indiemarketer", key: GOOD_KEY }]),
  });
  fixed.deps.home = w.deps.home;
  expect(
    stepOf(await kit(fixed, ["add", "indiemarketer", "--agent", "none", "--no-service"], SERVER), "licence")?.status,
  ).toBe("done");
  const doc = await kit(fixed, ["doctor", "indiemarketer"], SERVER);
  const checks = (doc.data.tools as { checks: { id: string; status: string; detail: string }[] }[])[0]?.checks ?? [];
  expect(checks.find((c) => c.id === "key-source")).toMatchObject({ status: "pass" });
});

test("includedToolKeys.support: one line of text, copied with the url", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-tools-support-"));
  roots.push(dir);
  writeFileSync(
    join(dir, "kit.json"),
    JSON.stringify({ includedToolKeys: { url: KEY_SERVER, support: " help@acme.example " } }),
  );
  expect(includedToolKeysFor(dir)).toEqual({ url: KEY_SERVER, support: "help@acme.example" });
  writeFileSync(join(dir, "kit.json"), JSON.stringify({ includedToolKeys: { url: KEY_SERVER, support: "a\nb" } }));
  expect(() => includedToolKeysFor(dir)).toThrow("includedToolKeys.support must be one line of text");
});
