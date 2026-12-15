/**
 * The tools `kit tools` installs: the two marketing tools made by the kit's authors (docs/INCLUDED-TOOLS.md).
 * Every step installs the tool's own signed build from its official download, never source. Licence keys come from
 * `--key-stdin`/`--key`, the tool's environment variable or the kit licence server (tools/keys.ts) and never reach output, logs,
 * a file, another process's command line or a child's environment (lib.ts childEnv).
 */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { KeyLookup } from "./keys.ts";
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
  /** The licence key, looked up only when the tool is not licensed yet (`--key`, env, or the kit licence server). */
  key: () => Promise<KeyLookup>;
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

// --- Indie Marketer: social posting server (Linux; macOS with a launchd LaunchAgent) ------------------------------

const IM_BIN = "indiemarketer-server";
const IM_INSTALLER = "https://indiemarketer.app/install.sh";
/** The installer's sha256, published next to it; without it nothing is run (fail closed). */
const IM_INSTALLER_SHA = `${IM_INSTALLER}.sha256`;
const IM_UNIT = "indiemarketer-server";
const IM_LABEL = "app.indiemarketer.server";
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

/** Can this machine run the server as a background service, and is it running as one? */
interface ServicePlan {
  /** The installer option that sets the service up. */
  flag: "--systemd" | "--launchd";
  ok: boolean;
  why?: string;
  active(): Promise<boolean>;
}

async function imServicePlan(deps: ToolDeps): Promise<ServicePlan> {
  const uid = (await deps.run(["id", "-u"], { timeoutMs: 10_000 })).out.trim();
  if (deps.platform === "darwin") {
    const plan = {
      flag: "--launchd" as const,
      // Loaded is not running: a crashed agent waiting for its restart is still printed, without `state = running`.
      active: async () => {
        const got = await deps.run(["launchctl", "print", `gui/${uid}/${IM_LABEL}`], { timeoutMs: 10_000 });
        return got.code === 0 && /^\s*state = running\s*$/m.test(got.out);
      },
    };
    if (uid === "0") return { ...plan, ok: false, why: "a LaunchAgent is for a normal user, not root" };
    const gui = await deps.run(["launchctl", "print", `gui/${uid}`], { timeoutMs: 10_000 });
    return gui.code === 0
      ? { ...plan, ok: true }
      : { ...plan, ok: false, why: "no launchd login session (gui domain)" };
  }
  const scope = uid === "0" ? [] : ["--user"];
  const plan = {
    flag: "--systemd" as const,
    active: async () =>
      (await deps.run(["systemctl", ...scope, "is-active", "--quiet", IM_UNIT], { timeoutMs: 10_000 })).code === 0,
  };
  if (!which(deps, "systemctl")) return { ...plan, ok: false, why: "this machine has no systemd" };
  const probe = await deps.run(["systemctl", ...scope, "show-environment"], { timeoutMs: 10_000 });
  return probe.code === 0
    ? { ...plan, ok: true }
    : {
        ...plan,
        ok: false,
        why: `no systemd ${scope.length ? "user " : ""}manager answers (usual in containers and in WSL without systemd)`,
      };
}

const foreground = (bin: string) =>
  `keep \`${bin} serve\` running yourself (e.g. in tmux), or turn on systemd (WSL: [boot] systemd=true in /etc/wsl.conf, then wsl --shutdown) and run kit tools add indiemarketer again to set up the service`;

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
    // The service is its own step: probed first, set up on any run where it is missing (also after --no-service).
    const plan = options.noService ? null : await imServicePlan(deps);
    const flags = plan?.ok ? [plan.flag] : [];
    let bin = imBin(deps);
    let viaInstaller = false;
    if (bin) steps.push({ id: "install", status: "skipped", detail: `${IM_BIN} is installed (${bin})` });
    else {
      const install = await imInstall(deps, flags, options.inherit);
      steps.push(install);
      if (install.status === "failed") return steps;
      viaInstaller = true;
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
    steps.push(await imService(deps, bin, plan, viaInstaller, options.inherit));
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
            fix: `run kit tools add indiemarketer (without --no-service) to set up the background service where this machine has one, or keep \`${IM_BIN} serve\` running`,
          },
    );
    try {
      const status = await imJson(deps, bin, ["license"]);
      const s = status as { state?: string; plan?: string; summary?: string };
      checks.push(
        imLicensed(status)
          ? {
              id: "licence",
              status: "pass",
              // The server's own line names where the licence comes from ("Licensed (AutopilotKit). ...").
              detail: s.summary ? `licence active: ${s.summary}` : `licence active (${s.plan ?? s.state})`,
            }
          : {
              id: "licence",
              status: "fail",
              detail: `licence not active (${s.state ?? "unknown"}): ${s.summary ?? ""}`.trim(),
              fix: "kit tools add indiemarketer (fetches the key included with the kit licence; or set INDIEMARKETER_LICENSE_KEY)",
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

/** The installer's text, only when its sha256 matches the one published next to it. */
async function imVerifiedInstaller(deps: ToolDeps): Promise<{ script: Uint8Array } | { why: string }> {
  const sums = await deps.fetch(IM_INSTALLER_SHA);
  if (!sums.ok)
    return {
      why: `the installer's checksum (${IM_INSTALLER_SHA}) is not published (HTTP ${sums.status}), so the installer was not run. Try again later, or install by hand from https://indiemarketer.app/download`,
    };
  const expected = /\b[0-9a-f]{64}\b/i.exec(await sums.text())?.[0]?.toLowerCase();
  if (!expected) return { why: `${IM_INSTALLER_SHA} holds no sha256; the installer was not run` };
  const res = await deps.fetch(IM_INSTALLER);
  if (!res.ok) return { why: `download of ${IM_INSTALLER} answered ${res.status}` };
  const script = new Uint8Array(await res.arrayBuffer());
  const got = new Bun.CryptoHasher("sha256").update(script).digest("hex");
  if (got !== expected)
    return {
      why: `the installer does not match its published sha256 (expected ${expected}, got ${got}); it was not run`,
    };
  return { script };
}

async function imInstall(deps: ToolDeps, flags: string[], inherit: boolean, extra: string[] = []): Promise<Step> {
  const dir = deps.tmp();
  try {
    const verified = await imVerifiedInstaller(deps);
    if ("why" in verified) return { id: "install", status: "failed", detail: verified.why };
    const file = join(dir, "install.sh");
    writeFileSync(file, verified.script, { mode: 0o700 });
    const got = await deps.run(["sh", file, ...flags, ...extra], { timeoutMs: 600_000, inherit });
    return got.code === 0
      ? {
          id: "install",
          status: "done",
          detail: `installed with the official installer (sha256 checked)${flags.length ? ` (${flags[0]})` : ""}`,
        }
      : { id: "install", status: "failed", detail: `installer failed (exit ${got.code}): ${got.out.slice(-400)}` };
  } catch (error) {
    return { id: "install", status: "failed", detail: `download failed: ${(error as Error).message}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The background service: kept when it runs, set up (the verified installer with its service option) when not. */
async function imService(
  deps: ToolDeps,
  bin: string,
  plan: ServicePlan | null,
  viaInstaller: boolean,
  inherit: boolean,
): Promise<Step> {
  if (!plan) return { id: "service", status: "skipped", detail: `--no-service: ${foreground(bin)}` };
  if (!plan.ok)
    return { id: "service", status: "human", detail: `no background service here (${plan.why}): ${foreground(bin)}` };
  if (await plan.active())
    return { id: "service", status: viaInstaller ? "done" : "skipped", detail: "background service is running" };
  if (viaInstaller)
    return {
      id: "service",
      status: "failed",
      detail: `the installer ran with ${plan.flag} but the service is not running`,
    };
  // Installed earlier without the service (--no-service, or a failed service setup): set it up now, in place.
  const repair = await imInstall(deps, [plan.flag], inherit, ["--dir", dirname(bin)]);
  if (repair.status === "failed") return { ...repair, id: "service" };
  return (await plan.active())
    ? { id: "service", status: "done", detail: `background service set up (${plan.flag})` }
    : { id: "service", status: "failed", detail: `the installer ran with ${plan.flag} but the service is not running` };
}

/**
 * How this server build takes a licence key: stdin or its environment variable (never seen by other processes). The
 * argument (old builds) only when the help ran and names `activate` without either; unknown when the help did not run.
 */
async function imKeyInput(deps: ToolDeps, bin: string): Promise<"stdin" | "env" | "argv" | "unknown"> {
  const kind = (text: string) =>
    text.includes("--key-stdin") ? "stdin" : text.includes("INDIEMARKETER_LICENSE_KEY") ? "env" : null;
  const top = await deps.run([bin, "--help"], { timeoutMs: 20_000 });
  const fromTop = kind(top.out);
  if (fromTop) return fromTop;
  const sub = await deps.run([bin, "activate", "--help"], { timeoutMs: 20_000 });
  const fromSub = kind(sub.out);
  if (fromSub) return fromSub;
  return top.code !== 127 && /\bactivate\b/.test(top.out) ? "argv" : "unknown";
}

async function imActivate(deps: ToolDeps, bin: string, lookup: AddOptions["key"]): Promise<Step> {
  try {
    if (imLicensed(await imJson(deps, bin, ["license"])))
      return { id: "licence", status: "skipped", detail: "licence already active" };
  } catch {
    // Unreadable before activation (e.g. the server is still starting): try the key anyway.
  }
  const found = await lookup();
  if (found.key === undefined) return { id: "licence", status: "human", detail: found.why };
  const key = found.key;
  const mode = await imKeyInput(deps, bin);
  if (mode === "unknown")
    return {
      id: "licence",
      status: "human",
      detail: `could not tell how ${bin} takes a licence key (its --help did not answer), so no key was passed: ask the user to run \`${bin} activate --key-stdin\` and paste the key, then kit tools doctor indiemarketer`,
    };
  const got =
    mode === "stdin"
      ? await deps.run([bin, "activate", "--key-stdin"], { input: `${key}\n`, timeoutMs: 60_000 })
      : mode === "env"
        ? await deps.run([bin, "activate"], { env: { INDIEMARKETER_LICENSE_KEY: key }, timeoutMs: 60_000 })
        : // An older server reads the key only as an argument; the next update takes it on stdin.
          await deps.run([bin, "activate", key], { timeoutMs: 60_000 });
  const older = mode === "argv" ? " (an older server build: update it to keep the key off the command line)" : "";
  return got.code === 0
    ? { id: "licence", status: "done", detail: `licence activated on this machine (one device)${older}` }
    : { id: "licence", status: "failed", detail: `activation failed: ${scrub(got.out, key).slice(-300)}` };
}

// --- ShowTake: demo video app for macOS 26+ ----------------------------------------------------------------------

const ST_LATEST = "https://api.showtake.app/download/latest.json?src=kit";
const ST_HOST = "downloads.showtake.app";
/** Who signs the app: the Developer ID team and the bundle identifier; anything else is not copied. */
const ST_TEAM = "6US4UJUN65";
const ST_BUNDLE = "app.showtake.ShowTake";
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
              fix: "kit tools add showtake (fetches the key included with the kit licence; or set SHOWTAKE_LICENSE_KEY), or paste the key in ShowTake > Settings > License",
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
    const gate = await deps.run(["spctl", "-a", "-vv", "-t", "exec", app], { timeoutMs: 60_000 });
    if (gate.code !== 0 || !/: accepted/.test(gate.out) || !/source=Notarized Developer ID/.test(gate.out))
      return fail(
        `Gatekeeper did not accept the app as notarized (exit ${gate.code}): ${gate.out.slice(0, 300)}; nothing installed`,
      );
    const sig = await deps.run(["codesign", "-dv", "--verbose=2", app], { timeoutMs: 60_000 });
    const field = (name: string) => new RegExp(`^${name}=(.+)$`, "m").exec(sig.out)?.[1]?.trim();
    if (sig.code !== 0 || field("TeamIdentifier") !== ST_TEAM || field("Identifier") !== ST_BUNDLE)
      return fail(
        `the app is not ${ST_BUNDLE} signed by team ${ST_TEAM} (team ${field("TeamIdentifier") ?? "none"}, identifier ${field("Identifier") ?? "none"}); nothing installed`,
      );
    const copy = await deps.run(["ditto", app, stApp(deps)], { timeoutMs: 300_000 });
    if (copy.code !== 0) return fail(`copy to ${deps.appsDir} failed: ${copy.out.slice(-300)}`);
    return {
      id: "install",
      status: "done",
      detail: `installed ShowTake ${latest.version ?? ""} (checksum, notarization and signer checked)`,
    };
  } catch (error) {
    return fail(`install failed: ${(error as Error).message}`);
  } finally {
    if (attached) await deps.run(["hdiutil", "detach", mnt], { timeoutMs: 60_000 });
    rmSync(dir, { recursive: true, force: true });
  }
}

async function stActivate(deps: ToolDeps, lookup: AddOptions["key"]): Promise<Step> {
  const argv = [stMcp(deps)];
  try {
    if (isPro(await mcpTool(argv, "license_status", {}, deps.env)))
      return { id: "licence", status: "skipped", detail: "already Pro on this Mac" };
  } catch {
    // The app may still be starting; activation below reports its own error.
  }
  const found = await lookup();
  if (found.key === undefined) return { id: "licence", status: "human", detail: found.why };
  const key = found.key;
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
    const result = await mcpTool(argv, tool, { key }, deps.env);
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
