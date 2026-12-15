/**
 * The tools `kit tools` installs: the two marketing tools made by the kit's authors (docs/INCLUDED-TOOLS.md).
 * Every step installs the tool's own signed build from its official download, never source. Licence keys come from
 * `--key` or the tool's environment variable and never reach output, logs or a file.
 */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Check,
  type McpServer,
  mcpCheck,
  mcpTool,
  mcpToolNames,
  registerMcp,
  type Step,
  scrub,
  sha256File,
  type ToolDeps,
  which,
} from "./lib.ts";

export interface AddOptions {
  key?: string;
  /** Install no background service (systemd / launchd). */
  noService: boolean;
  agents: ("claude" | "codex")[];
  inherit: boolean;
}

export interface Tool {
  name: string;
  title: string;
  summary: string;
  site: string;
  keyEnv: string;
  /** Operating systems it installs on, in words. */
  runsOn: string;
  /** On an unsupported machine: `skip` cleanly, or `human` (a person must prepare the machine, e.g. WSL). */
  unsupported: "skip" | "human";
  supported(deps: ToolDeps): Promise<{ ok: boolean; why?: string }>;
  installed(deps: ToolDeps): boolean;
  add(deps: ToolDeps, options: AddOptions): Promise<Step[]>;
  doctor(deps: ToolDeps): Promise<Check[]>;
}

// --- Indie Marketer: social posting server (Linux; macOS with launchd once its installer has it) ----------------

const IM_BIN = "indiemarketer-server";
const IM_INSTALLER = "https://indiemarketer.app/install.sh";
const imBin = (deps: ToolDeps) => which(deps, IM_BIN, [join(deps.home, ".local", "bin")]);
const imServer = (bin: string): McpServer => ({
  names: ["indiemarketer", "indie-marketer"],
  command: bin,
  args: ["mcp"],
  scope: "project",
});
const CONNECT_GUIDE = "skill kit-install-tools, references/connect-accounts.md";

async function imJson(deps: ToolDeps, bin: string, args: string[]): Promise<unknown> {
  const got = await deps.run([bin, ...args, "--json"], { timeoutMs: 60_000 });
  if (got.code !== 0) throw new Error(got.out.split("\n").slice(-3).join(" ") || `exit ${got.code}`);
  return JSON.parse(got.out.slice(got.out.search(/[[{]/)));
}

const imLicensed = (status: unknown) => {
  const s = status as { state?: string; plan?: string };
  return s?.state === "licensed" || s?.state === "updates_expired";
};

const indieMarketer: Tool = {
  name: "indiemarketer",
  title: "Indie Marketer",
  summary: "Social posting and scheduling server with an MCP server for the agent",
  site: "https://indiemarketer.app",
  keyEnv: "INDIEMARKETER_LICENSE_KEY",
  runsOn: "Linux (x64, arm64, glibc); macOS with a launchd service; Windows through WSL2",
  unsupported: "human",
  async supported(deps) {
    if (deps.platform === "win32")
      return { ok: false, why: "Indie Marketer runs on Linux: on Windows, install WSL2 and run this in WSL" };
    if (deps.platform !== "linux" && deps.platform !== "darwin")
      return { ok: false, why: `no build for ${deps.platform}` };
    return { ok: true };
  },
  installed: (deps) => imBin(deps) !== null,
  async add(deps, options) {
    const steps: Step[] = [];
    let bin = imBin(deps);
    if (bin) steps.push({ id: "install", status: "skipped", detail: `${IM_BIN} is installed (${bin})` });
    else {
      const install = await imInstall(deps, options);
      steps.push(install);
      if (install.status === "failed") return steps;
      bin = imBin(deps);
      if (!bin)
        return [...steps, { id: "install", status: "failed", detail: `installer ran but ${IM_BIN} is not found` }];
    }
    const init = await deps.run([bin, "init"], { timeoutMs: 60_000 });
    steps.push(
      init.code === 0
        ? { id: "init", status: "done", detail: "data folder ready (init is safe to repeat)" }
        : { id: "init", status: "failed", detail: `${IM_BIN} init failed: ${init.out.slice(-300)}` },
    );
    if (init.code !== 0) return steps;
    steps.push(await imActivate(deps, bin, options.key));
    for (const agent of options.agents) steps.push(await registerMcp(deps, agent, imServer(bin)));
    if (!options.agents.length)
      steps.push({ id: "mcp", status: "human", detail: `register the MCP server: command ${bin}, argument mcp` });
    steps.push({
      id: "connect-accounts",
      status: "human",
      detail: `connect at least one account with the user's own developer app, one network at a time (${CONNECT_GUIDE}); then kit tools doctor indiemarketer`,
    });
    return steps;
  },
  async doctor(deps) {
    const bin = imBin(deps);
    if (!bin)
      return [
        { id: "binary", status: "fail", detail: `${IM_BIN} is not installed`, fix: "kit tools add indiemarketer" },
      ];
    const checks: Check[] = [];
    const version = await deps.run([bin, "version"], { timeoutMs: 20_000 });
    checks.push(
      version.code === 0
        ? { id: "binary", status: "pass", detail: `${bin} ${version.out.split("\n")[0] ?? ""}`.trim() }
        : {
            id: "binary",
            status: "fail",
            detail: `${bin} does not run: ${version.out.slice(0, 200)}`,
            fix: "kit tools add indiemarketer",
          },
    );
    const health = await deps.run([bin, "health", "--json"], { timeoutMs: 20_000 });
    checks.push(
      health.code === 0
        ? { id: "server", status: "pass", detail: "server is running (scheduler healthy)" }
        : {
            id: "server",
            status: "fail",
            detail: "the server is not running or its scheduler is behind",
            fix: `start it: re-run kit tools add indiemarketer without --no-service, or keep \`${IM_BIN} serve\` running`,
          },
    );
    try {
      const status = await imJson(deps, bin, ["license"]);
      const s = status as { state?: string; plan?: string; summary?: string };
      checks.push(
        imLicensed(status)
          ? { id: "licence", status: "pass", detail: `licence active (${s.plan ?? s.state})` }
          : {
              id: "licence",
              status: "fail",
              detail: `licence not active (${s.state ?? "unknown"}): ${s.summary ?? ""}`.trim(),
              fix: "kit tools add indiemarketer with INDIEMARKETER_LICENSE_KEY set (the key from the purchase)",
            },
      );
    } catch (error) {
      checks.push({
        id: "licence",
        status: "fail",
        detail: `licence status unreadable: ${(error as Error).message}`.slice(0, 300),
        fix: "start the server, then run kit tools doctor indiemarketer again",
      });
    }
    checks.push(await mcpCheck(deps, imServer(bin), "kit tools add indiemarketer"));
    try {
      const accounts = (await imJson(deps, bin, ["accounts"])) as { status?: string; network?: string }[];
      const connected = (Array.isArray(accounts) ? accounts : []).filter((a) => a.status === "connected");
      checks.push(
        connected.length
          ? {
              id: "accounts",
              status: "pass",
              detail: `${connected.length} connected: ${[...new Set(connected.map((a) => a.network))].join(", ")}`,
            }
          : {
              id: "accounts",
              status: "fail",
              detail: "no connected account",
              fix: `walk the user through ${CONNECT_GUIDE}`,
            },
      );
    } catch (error) {
      checks.push({
        id: "accounts",
        status: "fail",
        detail: `accounts unreadable: ${(error as Error).message}`.slice(0, 300),
        fix: "start the server, then run kit tools doctor indiemarketer again",
      });
    }
    return checks;
  },
};

async function imInstall(deps: ToolDeps, options: AddOptions): Promise<Step> {
  const service = options.noService ? [] : deps.platform === "darwin" ? ["--launchd"] : ["--systemd"];
  const dir = deps.tmp();
  try {
    const res = await deps.fetch(IM_INSTALLER);
    if (!res.ok)
      return { id: "install", status: "failed", detail: `download of ${IM_INSTALLER} answered ${res.status}` };
    const script = await res.text();
    if (deps.platform === "darwin" && !script.includes("--launchd"))
      return {
        id: "install",
        status: "failed",
        detail: `the official installer (${IM_INSTALLER}) does not support macOS yet (no --launchd option). Install the Mac app from https://indiemarketer.app/download, or run this again once the installer has macOS support`,
      };
    const file = join(dir, "install.sh");
    writeFileSync(file, script, { mode: 0o700 });
    const got = await deps.run(["sh", file, ...service], { timeoutMs: 600_000, inherit: options.inherit });
    return got.code === 0
      ? {
          id: "install",
          status: "done",
          detail: `installed with the official installer${service.length ? ` (${service[0]})` : ""}`,
        }
      : { id: "install", status: "failed", detail: `installer failed (exit ${got.code}): ${got.out.slice(-400)}` };
  } catch (error) {
    return { id: "install", status: "failed", detail: `download failed: ${(error as Error).message}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function imActivate(deps: ToolDeps, bin: string, key?: string): Promise<Step> {
  try {
    if (imLicensed(await imJson(deps, bin, ["license"])))
      return { id: "licence", status: "skipped", detail: "licence already active" };
  } catch {
    // Unreadable before activation (e.g. the server is still starting): try the key anyway.
  }
  if (!key)
    return {
      id: "licence",
      status: "human",
      detail:
        "no licence key: set INDIEMARKETER_LICENSE_KEY (from the purchase) and run this again; the free posts work meanwhile",
    };
  const got = await deps.run([bin, "activate", key], { timeoutMs: 60_000 });
  return got.code === 0
    ? { id: "licence", status: "done", detail: "licence activated on this machine (one device)" }
    : { id: "licence", status: "failed", detail: `activation failed: ${scrub(got.out, key).slice(-300)}` };
}

// --- ShowTake: demo video app for macOS 26+ ----------------------------------------------------------------------

const ST_LATEST = "https://api.showtake.app/download/latest.json?src=kit";
const ST_HOST = "downloads.showtake.app";
const stApp = (deps: ToolDeps) => join(deps.appsDir, "ShowTake.app");
const stMcp = (deps: ToolDeps) => join(stApp(deps), "Contents", "MacOS", "showtake-mcp");
const stServer = (deps: ToolDeps): McpServer => ({
  names: ["showtake"],
  command: stMcp(deps),
  args: [],
  scope: "user",
});
const PANES = [
  "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
];
/** MCP tools a ShowTake build may offer to activate a key without the app window, newest name first. */
const ST_ACTIVATE_TOOLS = ["activate_license", "activate"];

const isPro = (status: unknown) => {
  const s = status as { plan?: string; state?: string };
  return !!s?.plan && s.plan !== "free" && (s.state === "active" || s.state === "offline_grace");
};

const showTake: Tool = {
  name: "showtake",
  title: "ShowTake",
  summary: "Demo videos and store previews of iOS and Mac apps, filmed by the agent through its MCP server",
  site: "https://showtake.app",
  keyEnv: "SHOWTAKE_LICENSE_KEY",
  runsOn: "macOS 26 or later",
  unsupported: "skip",
  async supported(deps) {
    if (deps.platform !== "darwin") return { ok: false, why: "ShowTake runs only on macOS 26 or later" };
    const v = await deps.run(["sw_vers", "-productVersion"], { timeoutMs: 10_000 });
    const major = Number.parseInt(v.out, 10);
    if (!(major >= 26)) return { ok: false, why: `ShowTake needs macOS 26 or later (this Mac: ${v.out || "unknown"})` };
    return { ok: true };
  },
  installed: (deps) => existsSync(stMcp(deps)),
  async add(deps, options) {
    const steps: Step[] = [];
    if (existsSync(stMcp(deps)))
      steps.push({ id: "install", status: "skipped", detail: `${stApp(deps)} is installed` });
    else {
      const install = await stInstall(deps);
      steps.push(install);
      if (install.status === "failed") return steps;
    }
    for (const agent of options.agents) steps.push(await registerMcp(deps, agent, stServer(deps)));
    if (!options.agents.length)
      steps.push({
        id: "mcp",
        status: "human",
        detail: `register the MCP server: command ${stMcp(deps)}, no arguments`,
      });
    const opened = await deps.run(["open", "-g", "-a", stApp(deps)], { timeoutMs: 30_000 });
    steps.push(
      opened.code === 0
        ? { id: "first-launch", status: "done", detail: "opened ShowTake once so macOS registers it" }
        : { id: "first-launch", status: "failed", detail: `open failed: ${opened.out.slice(0, 200)}` },
    );
    steps.push({
      id: "permissions",
      status: "human",
      detail: `ask the user to turn on ShowTake in Screen Recording and Accessibility (System Settings > Privacy & Security; open ${PANES.join(" and ")}); only needed to film Mac apps`,
    });
    steps.push(await stActivate(deps, options.key));
    return steps;
  },
  async doctor(deps) {
    const support = await this.supported(deps);
    if (!support.ok) return [{ id: "platform", status: "skip", detail: support.why ?? "not supported here" }];
    if (!existsSync(stMcp(deps)))
      return [{ id: "app", status: "fail", detail: `${stApp(deps)} is missing`, fix: "kit tools add showtake" }];
    const checks: Check[] = [{ id: "app", status: "pass", detail: `${stApp(deps)} is installed` }];
    checks.push(await mcpCheck(deps, stServer(deps), "kit tools add showtake"));
    try {
      const status = (await mcpTool([stMcp(deps)], "license_status", {}, deps.env)) as {
        plan?: string;
        state?: string;
      };
      checks.push(
        isPro(status)
          ? { id: "licence", status: "pass", detail: `Pro (${status.plan}, ${status.state})` }
          : {
              id: "licence",
              status: "fail",
              detail: `not Pro (plan ${status?.plan ?? "unknown"}, state ${status?.state ?? "unknown"})`,
              fix: "kit tools add showtake with SHOWTAKE_LICENSE_KEY set, or paste the key in ShowTake > Settings > License",
            },
      );
    } catch (error) {
      checks.push({
        id: "licence",
        status: "fail",
        detail: `license_status over MCP failed: ${(error as Error).message}`.slice(0, 300),
        fix: "open ShowTake once (open -a ShowTake), then run kit tools doctor showtake again",
      });
    }
    return checks;
  },
};

async function stInstall(deps: ToolDeps): Promise<Step> {
  const dir = deps.tmp();
  const mnt = join(dir, "mnt");
  let attached = false;
  const fail = (detail: string): Step => ({ id: "install", status: "failed", detail });
  try {
    const res = await deps.fetch(ST_LATEST);
    if (!res.ok) return fail(`release list answered ${res.status}`);
    const latest = (await res.json()) as { url?: string; sha256?: string; version?: string };
    const url = new URL(latest.url ?? "");
    if (url.protocol !== "https:" || url.hostname !== ST_HOST || !/^[0-9a-f]{64}$/.test(latest.sha256 ?? ""))
      return fail(`unexpected release list (url ${latest.url}); nothing installed`);
    const dmg = join(dir, "ShowTake.dmg");
    const body = await deps.fetch(url.href);
    if (!body.ok) return fail(`download answered ${body.status}`);
    writeFileSync(dmg, new Uint8Array(await body.arrayBuffer()));
    const got = sha256File(dmg);
    if (got !== latest.sha256)
      return fail(`checksum mismatch (expected ${latest.sha256}, got ${got}); nothing installed`);
    const attach = await deps.run(["hdiutil", "attach", "-nobrowse", "-readonly", "-mountpoint", mnt, dmg], {
      timeoutMs: 120_000,
    });
    if (attach.code !== 0) return fail(`hdiutil attach failed: ${attach.out.slice(-300)}`);
    attached = true;
    const app = join(mnt, "ShowTake.app");
    const gate = await deps.run(["spctl", "-a", "-vv", app], { timeoutMs: 60_000 });
    if (!/accepted/.test(gate.out) || !/Notarized Developer ID/.test(gate.out))
      return fail(`Gatekeeper did not accept the app as notarized: ${gate.out.slice(0, 300)}; nothing installed`);
    const copy = await deps.run(["ditto", app, stApp(deps)], { timeoutMs: 300_000 });
    if (copy.code !== 0) return fail(`copy to ${deps.appsDir} failed: ${copy.out.slice(-300)}`);
    return {
      id: "install",
      status: "done",
      detail: `installed ShowTake ${latest.version ?? ""} (checksum and notarization checked)`,
    };
  } catch (error) {
    return fail(`install failed: ${(error as Error).message}`);
  } finally {
    if (attached) await deps.run(["hdiutil", "detach", mnt], { timeoutMs: 60_000 });
    rmSync(dir, { recursive: true, force: true });
  }
}

async function stActivate(deps: ToolDeps, key?: string): Promise<Step> {
  const argv = [stMcp(deps)];
  try {
    if (isPro(await mcpTool(argv, "license_status", {}, deps.env)))
      return { id: "licence", status: "skipped", detail: "already Pro on this Mac" };
  } catch {
    // The app may still be starting; activation below reports its own error.
  }
  if (!key)
    return {
      id: "licence",
      status: "human",
      detail:
        "no licence key: set SHOWTAKE_LICENSE_KEY (from the purchase) and run this again; the Free plan works meanwhile",
    };
  const inApp: Step = {
    id: "licence",
    status: "human",
    detail:
      "this ShowTake build has no activation over MCP: ask the user to paste the licence key from the purchase in ShowTake > Settings > License",
  };
  try {
    const names = await mcpToolNames(argv, deps.env);
    const tool = ST_ACTIVATE_TOOLS.find((t) => names.includes(t));
    if (!tool) return inApp;
    const result = await mcpTool(argv, tool, { license_key: key, key }, deps.env);
    return isPro(result) || isPro((result as { status?: unknown })?.status)
      ? { id: "licence", status: "done", detail: "licence activated on this Mac (Pro)" }
      : { id: "licence", status: "done", detail: "activation sent; kit tools doctor showtake confirms Pro" };
  } catch (error) {
    return {
      id: "licence",
      status: "failed",
      detail: `activation failed: ${scrub((error as Error).message, key).slice(0, 300)}`,
    };
  }
}

export const TOOLS: Tool[] = [indieMarketer, showTake];
