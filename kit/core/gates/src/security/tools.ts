/**
 * Pinned security tools (`tools.json`): the scanners (gitleaks, osv-scanner), age (post-quantum backup encryption) and,
 * host-only, grype + syft (container image and OS package scan of the host-security module):
 * where they are, and installing them with a checksum check.
 *
 *   bun kit/core/gates/src/security/tools.ts install [--dir <dir>]   # default: the first writable dir below
 *   bun kit/core/gates/src/security/tools.ts check                    # exit 1 when one is missing
 *   bun kit/core/gates/src/security/tools.ts pin <name> <version>     # rewrite version + sums (pin.ts)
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

export type ToolName = "gitleaks" | "osv-scanner" | "age" | "grype" | "syft";
/** What `install`/`check` and every gate host need. */
export const TOOLS: ToolName[] = ["gitleaks", "osv-scanner", "age"];
/** Host-only: the host-security module's container image and OS package scan installs these (never dev machines). */
export const HOST_TOOLS: ToolName[] = ["grype", "syft"];

type Pin = {
  version: string;
  url: string;
  archive: "tar.gz" | "binary";
  /** Files to take out of the archive: installed name -> path in the archive (default: `name` -> `name`). */
  bins?: Record<string, string>;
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

/** Every file a tool installs (`age` also installs `age-keygen-<version>`), as [archive member, installed file]. */
export const toolBins = (name: ToolName): [string, string][] =>
  Object.entries(PINS[name].bins ?? { [name]: name }).map(([bin, member]) => [member, `${bin}-${PINS[name].version}`]);

/** Every file of the pin is in `dir` (a half-installed `age` without `age-keygen` is not installed). */
export const toolComplete = (name: ToolName, dir: string): boolean =>
  toolBins(name).every(([, f]) => existsSync(join(dir, f)));

/** The pinned binary of `name`, or null when no dir has all of its files. */
export function findTool(name: ToolName, env: Record<string, string | undefined> = process.env): string | null {
  for (const dir of toolDirs(env)) if (toolComplete(name, dir)) return join(dir, toolFile(name));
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
  if (toolComplete(name, dir)) return target;
  const rel = release(name);
  if (!rel) throw new Error(`${name}: no pinned build for ${process.platform}/${process.arch}`);
  const res = await fetcher(rel.url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${name}: download failed: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const got = sha256(bytes);
  if (got !== rel.sha256)
    throw new Error(`${name}: checksum mismatch (got ${got}, pinned ${rel.sha256}): not installed`);
  mkdirSync(dir, { recursive: true });
  // staged next to the target: a rename from another filesystem (a tmpfs /tmp) fails with EXDEV
  const tmp = mkdtempSync(join(dir, `.kit-${name}-`));
  try {
    const file = join(tmp, "download");
    writeFileSync(file, bytes);
    if (PINS[name].archive === "binary") {
      chmodSync(file, 0o755);
      renameSync(file, target);
    } else {
      const bins = toolBins(name);
      const x = Bun.spawnSync(["tar", "-xzf", file, "-C", tmp, ...bins.map(([m]) => m)], {
        stdout: "ignore",
        stderr: "pipe",
      });
      if (x.exitCode !== 0) throw new Error(`${name}: unpack failed: ${x.stderr.toString().trim()}`);
      // the main file last: its presence is what `findTool` treats as installed
      for (const [m, f] of [
        ...bins.filter(([, f]) => f !== toolFile(name)),
        ...bins.filter(([, f]) => f === toolFile(name)),
      ]) {
        chmodSync(join(tmp, m), 0o755);
        renameSync(join(tmp, m), join(dir, f));
      }
    }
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
  } else if (verb === "pin" && rest[0] && rest[1]) {
    const { pinTool } = await import("./pin.ts");
    await pinTool(rest[0], rest[1]);
    console.log(`${rest[0]} ${rest[1]}: version and sums rewritten in tools.json`);
  } else {
    console.error("usage: tools.ts install [--dir <dir>] | check | pin <name> <version>");
    process.exit(2);
  }
}
