import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface HostCaps {
  /** `declared`: the list in `KIT_HOST_CAPS`, taken as is. `detected`: probed on this machine. */
  source: "declared" | "detected";
  caps: string[];
}

type Env = Record<string, string | undefined>;

const OS: Record<string, string> = { darwin: "macos", linux: "linux", win32: "windows" };
const PROBE_TIMEOUT_MS = 2000;

/** The tool is on PATH and exits 0 within the limit. */
function answers(argv: string[]): boolean {
  if (!Bun.which(argv[0] ?? "")) return false;
  try {
    const run = Bun.spawnSync(argv, {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: PROBE_TIMEOUT_MS,
      env: { ...process.env },
    });
    return run.exitCode === 0;
  } catch {
    return false;
  }
}

/**
 * Flatpaks build here: flatpak + flatpak-builder (>= 1.4.4) are installed and bubblewrap runs, either directly or (a distro that
 * restricts unprivileged user namespaces with AppArmor, such as Ubuntu 24.04) under the distro's own `flatpak`
 * profile, which flatpak-builder's `flatpak build` calls run in.
 */
export function flatpakSandbox(): boolean {
  if (!Bun.which("flatpak") || !Bun.which("flatpak-builder")) return false;
  // Flathub's linter needs the URLs flatpak-builder >= 1.4.4 composes (--compose-url-policy)
  const help = Bun.spawnSync(["flatpak-builder", "--help"], {
    stdout: "pipe",
    stderr: "ignore",
    timeout: PROBE_TIMEOUT_MS,
  });
  if (!help.stdout.toString().includes("--compose-url-policy")) return false;
  const bwrap = ["bwrap", "--ro-bind", "/", "/", "true"];
  if (answers(bwrap)) return true;
  let restricted = "";
  try {
    restricted = readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim();
  } catch {}
  return restricted === "1" && answers(["aa-exec", "-p", "flatpak", "--", ...bwrap]);
}

/** An executable file at an absolute path (a relative one, from an unset HOME, never counts). */
function runnable(path: string): boolean {
  if (!path.startsWith("/")) return false;
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const sdkDir = (env: Env) => [env.ANDROID_HOME, env.ANDROID_SDK_ROOT].find((dir) => dir && existsSync(dir));

/** One cheap, deterministic probe per capability. `signing` and names of your own have none: they are declared. */
const PROBES: Record<string, (env: Env) => boolean> = {
  xcode: () => Bun.which("xcodebuild") !== null,
  simulator: () => answers(["xcrun", "simctl", "help"]),
  docker: () => answers(["docker", "version", "--format", "{{.Server.Version}}"]),
  go: () => Bun.which("go") !== null,
  // x86_64 Linux that builds and runs Windows apps without Windows: a virtual display + Microsoft's MSIX packer (the
  // windows pack fetches its own pinned Wine)
  wine: (env) =>
    process.platform === "linux" &&
    process.arch === "x64" &&
    Bun.which("Xvfb") !== null &&
    (Bun.which("makemsix") !== null || Boolean(env.KIT_MAKEMSIX)),
  // Linux that builds Flatpaks: flatpak-builder with a working bubblewrap sandbox, or Docker for Flathub's CI image
  flatpak: () => process.platform === "linux" && (flatpakSandbox() || PROBES.docker?.({}) === true),
  // a full Chrome or Chromium (not the headless shell) for smoke runs that load an extension; CHROME_PATH names one
  chrome: (env) =>
    [env.CHROME_PATH, ...["chromium", "chromium-browser", "google-chrome", "chrome"].map((bin) => Bun.which(bin))].some(
      (path) => Boolean(path && existsSync(path) && !realpathSync(path).includes("headless")),
    ),
  "android-sdk": (env) => sdkDir(env) !== undefined,
  // Mobile UI flows (ios/android packs, gate:extended): the CLI on PATH or in its own installer's folder.
  maestro: (env) =>
    Bun.which("maestro", { PATH: env.PATH ?? "" }) !== null ||
    runnable(join(env.HOME ?? "", ".maestro", "bin", "maestro")),
  "android-emulator": (env) => {
    const sdk = sdkDir(env);
    return Boolean(sdk) && ["emulator", "emulator.exe"].some((name) => existsSync(join(sdk ?? "", "emulator", name)));
  },
};

/**
 * A capability no machine can probe (`buildq`, `signing`, names of your own): only a machine that declares it has it.
 * A build-queue job cannot be assumed to have it, so an offloaded gate leaves such steps to the calling machine.
 */
export function declaredOnly(cap: string): boolean {
  return !(cap in PROBES) && !isOsCap(cap);
}

/** `linux`, `macos`, `windows`: the operating system a step needs, not a tool. */
export function isOsCap(cap: string): boolean {
  return Object.values(OS).includes(cap);
}

const memo = new Map<string, boolean>();

/**
 * The machine's declared capabilities when `KIT_HOST_CAPS` is unset: the file `KIT_HOST_CAPS_FILE` names, else
 * `<home>/.config/kit/host-caps` (comma or whitespace separated, `#` comments). A machine declares its own names
 * (`buildq`, `signing`) once there, so a git hook, a cron or a shell without the variable runs the same steps.
 */
function capsFile(env: Env): string | undefined {
  const path = env.KIT_HOST_CAPS_FILE || join(env.HOME || homedir(), ".config", "kit", "host-caps");
  if (!existsSync(path)) return undefined;
  return readFileSync(path, "utf8").replace(/#.*$/gm, "");
}

/**
 * Capabilities of this machine. `KIT_HOST_CAPS` set = exactly that list. Unset = the operating system plus those of
 * `wanted` (what the steps ask for) whose probe answers; each probe runs once per process.
 */
export function hostCaps(wanted: string[], env: Env = process.env): HostCaps {
  const declared = env.KIT_HOST_CAPS ?? capsFile(env);
  if (declared !== undefined)
    return {
      source: "declared",
      caps: declared
        .split(/[,\s]+/)
        .map((cap) => cap.trim())
        .filter(Boolean),
    };
  const os = OS[process.platform];
  const caps = os ? [os] : [];
  for (const cap of [...new Set(wanted)].sort()) {
    const probe = PROBES[cap];
    if (!probe) continue;
    const key = env === process.env ? cap : "";
    const has = key && memo.has(key) ? memo.get(key) : probe(env);
    if (key) memo.set(key, Boolean(has));
    if (has) caps.push(cap);
  }
  return { source: "detected", caps };
}
