/**
 * Pinned security scanners (`tools.json`): where they are, and installing them with a checksum check.
 *
 *   bun kit/core/gates/src/security/tools.ts install [--dir <dir>]   # default: the first writable dir below
 *   bun kit/core/gates/src/security/tools.ts check                    # exit 1 when one is missing
 *
 * A tool is the file `<dir>/<name>-<version>`, so raising a pin never runs an old binary. Dirs, first hit wins:
 * `$KIT_SECURITY_BIN` (alone when set), `/usr/local/lib/kit-security/bin` (the host-security module installs there as root), then
 * `~/.cache/kit/security-tools`. Gates never download (a gate must stay fast and offline-safe): a missing tool is a
 * warning there and a finding of the daily `security` job.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import pins from "./tools.json" with { type: "json" };

export type ToolName = "gitleaks" | "osv-scanner";
export const TOOLS: ToolName[] = ["gitleaks", "osv-scanner"];

type Pin = {
  version: string;
  url: string;
  archive: "tar.gz" | "binary";
  arch: Record<string, string>;
  sha256: Record<string, string>;
};
const PINS = pins as unknown as Record<ToolName, Pin>;

export const HOST_TOOL_DIR = "/usr/local/lib/kit-security/bin";

/** `KIT_SECURITY_BIN` set = that dir only (tests, a buyer's own location). */
export function toolDirs(env: Record<string, string | undefined> = process.env): string[] {
  if (env.KIT_SECURITY_BIN) return [env.KIT_SECURITY_BIN];
  return [HOST_TOOL_DIR, join(env.HOME || homedir(), ".cache", "kit", "security-tools")];
}

export const toolFile = (name: ToolName) => `${name}-${PINS[name].version}`;

/** The pinned binary of `name`, or null when no dir has it. */
export function findTool(name: ToolName, env: Record<string, string | undefined> = process.env): string | null {
  for (const dir of toolDirs(env)) {
    const path = join(dir, toolFile(name));
    if (existsSync(path)) return path;
  }
  return null;
}

/** The release file of `name` for this machine: url and expected sha256 (null on an OS/arch with no pin). */
export function release(
  name: ToolName,
  platform: string = process.platform,
  arch: string = process.arch,
): { url: string; sha256: string } | null {
  const pin = PINS[name];
  const key = `${platform}_${arch}`;
  const sha256 = pin.sha256[key];
  const a = pin.arch[arch];
  if (!sha256 || !a) return null;
  return {
    url: pin.url.replaceAll("{version}", pin.version).replaceAll("{os}", platform).replaceAll("{arch}", a),
    sha256,
  };
}

export const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** Download, verify and place `name` in `dir`. Throws on a checksum mismatch; never keeps an unverified file. */
export async function installTool(name: ToolName, dir: string, fetcher: typeof fetch = fetch): Promise<string> {
  const target = join(dir, toolFile(name));
  if (existsSync(target)) return target;
  const rel = release(name);
  if (!rel) throw new Error(`${name}: no pinned build for ${process.platform}/${process.arch}`);
  const res = await fetcher(rel.url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${name}: download failed: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const got = sha256(bytes);
  if (got !== rel.sha256)
    throw new Error(`${name}: checksum mismatch (got ${got}, pinned ${rel.sha256}): not installed`);
  mkdirSync(dir, { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), `kit-${name}-`));
  try {
    const file = join(tmp, "download");
    writeFileSync(file, bytes);
    let bin = file;
    if (PINS[name].archive === "tar.gz") {
      const x = Bun.spawnSync(["tar", "-xzf", file, "-C", tmp, name], { stdout: "ignore", stderr: "pipe" });
      if (x.exitCode !== 0) throw new Error(`${name}: unpack failed: ${x.stderr.toString().trim()}`);
      bin = join(tmp, name);
    }
    chmodSync(bin, 0o755);
    renameSync(bin, target);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return target;
}

/**
 * Run a scanner with no secrets in its environment (only PATH, a scratch HOME and the locale) and a time limit.
 * Exit codes are the caller's to read: both scanners exit 1 when they found something.
 */
export function runTool(
  bin: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; home?: string } = {},
): { code: number | null; stdout: string; stderr: string } {
  const home = opts.home ?? tmpdir();
  const p = Bun.spawnSync([bin, ...args], {
    cwd: opts.cwd,
    // git (gitleaks' git scan) refuses a repo owned by another user without safe.directory: the scratch HOME has none
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: home,
      LANG: "C.UTF-8",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "*",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: opts.timeoutMs ?? 60_000,
  });
  return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
}

if (import.meta.main) {
  const [verb, ...rest] = process.argv.slice(2);
  const i = rest.indexOf("--dir");
  if (verb === "install") {
    const dirs = i >= 0 && rest[i + 1] ? [rest[i + 1] as string] : toolDirs();
    let code = 0;
    for (const name of TOOLS) {
      const have = findTool(name);
      if (have && i < 0) {
        console.log(`${name} ${PINS[name].version}: ${have}`);
        continue;
      }
      let done = false;
      for (const dir of dirs) {
        try {
          console.log(`${name} ${PINS[name].version}: installed ${await installTool(name, dir)}`);
          done = true;
          break;
        } catch (e) {
          if (/checksum/.test(String(e))) {
            console.error(String(e));
            break;
          }
        }
      }
      if (!done) {
        console.error(`${name}: not installed (no writable dir or download failed)`);
        code = 1;
      }
    }
    process.exit(code);
  } else if (verb === "check") {
    const missing = TOOLS.filter((t) => !findTool(t));
    for (const t of TOOLS) console.log(`${t} ${PINS[t].version}: ${findTool(t) ?? "missing"}`);
    process.exit(missing.length ? 1 : 0);
  } else {
    console.error("usage: tools.ts install [--dir <dir>] | check");
    process.exit(2);
  }
}
