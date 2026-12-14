import { existsSync, readFileSync } from "node:fs";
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

const sdkDir = (env: Env) => [env.ANDROID_HOME, env.ANDROID_SDK_ROOT].find((dir) => dir && existsSync(dir));

/** One cheap, deterministic probe per capability. `signing` and names of your own have none: they are declared. */
const PROBES: Record<string, (env: Env) => boolean> = {
  xcode: () => Bun.which("xcodebuild") !== null,
  simulator: () => answers(["xcrun", "simctl", "help"]),
  docker: () => answers(["docker", "version", "--format", "{{.Server.Version}}"]),
  go: () => Bun.which("go") !== null,
  "android-sdk": (env) => sdkDir(env) !== undefined,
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
