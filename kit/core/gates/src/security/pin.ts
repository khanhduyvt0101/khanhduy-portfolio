/**
 * `tools.ts pin <name> <version>`: rewrites one `tools.json` entry's version and every sha256 together, from the
 * project's own checksum file (`sums`), else by downloading each release file over https and hashing it. Records
 * `sumsFor: <version>`, so a version raised by hand or by the dependency bot without new sums fails
 * `pinProblems` (the gate test) until this runs. Nothing is installed.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface PinEntry {
  version: string;
  sumsFor?: string;
  /** Old style (scanners): one URL template with {version} {os} {arch}. */
  url?: string;
  arch?: Record<string, string>;
  /** Host binaries: base URL + one file name template per `<os>_<arch>`. */
  base?: string;
  files?: Record<string, string>;
  /** Checksum file name (relative to `base`, or of the URL's directory), or one per OS (`linux`, `darwin`). */
  sums?: string | Record<string, string>;
  sha256: Record<string, string>;
}

export const TOOLS_JSON = join(import.meta.dir, "tools.json");
const fill = (t: string, version: string) => t.replaceAll("{version}", version);

/** The download URL of every pinned `<os>_<arch>` of `pin` at `version`. */
export function releaseFiles(pin: PinEntry, version: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (pin.files && pin.base)
    for (const [key, file] of Object.entries(pin.files)) out[key] = fill(pin.base, version) + fill(file, version);
  else if (pin.url)
    for (const key of Object.keys(pin.sha256)) {
      const [os = "", arch = ""] = key.split("_");
      out[key] = fill(pin.url, version)
        .replaceAll("{os}", os)
        .replaceAll("{arch}", pin.arch?.[arch] ?? arch);
    }
  return out;
}

function sumsUrl(pin: PinEntry, version: string, key: string, fileUrl: string): string | null {
  const name = typeof pin.sums === "string" ? pin.sums : pin.sums?.[key.split("_")[0] ?? ""];
  if (!name) return null;
  const dir = pin.base ? fill(pin.base, version) : fileUrl.slice(0, fileUrl.lastIndexOf("/") + 1);
  return dir + fill(name, version);
}

/** `<sha256>  <file>` (or `<sha256> *<file>`) lines of a checksum file. */
export function parseSums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split("\n")) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/i.exec(line.trim());
    if (m?.[1] && m[2]) out.set(m[2].split("/").pop() ?? m[2], m[1].toLowerCase());
  }
  return out;
}

async function text(url: string, f: typeof fetch): Promise<string> {
  const res = await f(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

/** New sums of `pin` at `version`; throws when one file has no sum (nothing is written then). */
export async function sumsOf(pin: PinEntry, version: string, f: typeof fetch = fetch): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const cache = new Map<string, Map<string, string>>();
  for (const [key, url] of Object.entries(releaseFiles(pin, version))) {
    const file = url.slice(url.lastIndexOf("/") + 1);
    const sums = sumsUrl(pin, version, key, url);
    if (sums) {
      if (!cache.has(sums)) cache.set(sums, parseSums(await text(sums, f)));
      const sum = cache.get(sums)?.get(file);
      if (!sum) throw new Error(`${file} is not in ${sums}`);
      out[key] = sum;
    } else {
      const res = await f(url, { signal: AbortSignal.timeout(600_000) });
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      out[key] = new Bun.CryptoHasher("sha256").update(new Uint8Array(await res.arrayBuffer())).digest("hex");
    }
  }
  return out;
}

/** Entries whose version moved without new sums (`sumsFor` differs), or that lack a sum. Empty = consistent. */
export function pinProblems(pins: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const [name, raw] of Object.entries(pins)) {
    if (name.startsWith("_")) continue;
    const pin = raw as PinEntry;
    if (pin.sumsFor !== pin.version)
      problems.push(
        `${name}: version ${pin.version} but sums of ${pin.sumsFor}; run tools.ts pin ${name} ${pin.version}`,
      );
    const keys = pin.files ? Object.keys(pin.files) : Object.keys(pin.sha256);
    for (const key of keys)
      if (!/^[0-9a-f]{64}$/.test(pin.sha256[key] ?? "")) problems.push(`${name}: no sha256 for ${key}`);
  }
  return problems;
}

/** Rewrites `name` in tools.json at `version`. */
export async function pinTool(
  name: string,
  version: string,
  f: typeof fetch = fetch,
  file = TOOLS_JSON,
): Promise<void> {
  const pins = JSON.parse(readFileSync(file, "utf8")) as Record<string, PinEntry>;
  const pin = pins[name];
  if (!pin || name.startsWith("_")) throw new Error(`no tool "${name}" in tools.json`);
  const sha256 = await sumsOf(pin, version, f);
  pins[name] = { ...pin, version, sumsFor: version, sha256 };
  writeFileSync(file, `${JSON.stringify(pins, null, 2)}\n`);
}
