import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** Never copied or hashed: dependencies, build output, OS noise. */
const SKIP = new Set([
  ".git",
  "node_modules",
  ".DS_Store",
  "dist",
  "build",
  ".build",
  "coverage",
  ".turbo",
  ".wrangler",
  "DerivedData",
  ".gradle",
]);

export function sha(data: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

export function hashFile(path: string): string | null {
  return existsSync(path) && statSync(path).isFile() ? sha(readFileSync(path)) : null;
}

/** Files under `dir`, relative with forward slashes, sorted. Empty when `dir` does not exist. */
export function walk(dir: string, recursive = true): string[] {
  const out: string[] = [];
  const visit = (rel: string) => {
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      if (SKIP.has(entry.name) || entry.name.endsWith(".tsbuildinfo")) continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (recursive) visit(path);
      } else if (entry.isFile()) out.push(path);
    }
  };
  if (existsSync(dir) && statSync(dir).isDirectory()) visit("");
  return out.sort();
}

export function subdirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !SKIP.has(e.name))
    .map((e) => e.name)
    .sort();
}

export function readText(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function tryReadJson<T>(path: string): T | null {
  try {
    return existsSync(path) ? readJson<T>(path) : null;
  } catch {
    return null;
  }
}

export function writeText(path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** JSON layout of the repo's formatter, so files the kit writes pass its pre-commit check unchanged. */
interface JsonStyle {
  indent: string;
  /** Columns one indent level counts for. */
  indentWidth: number;
  lineWidth: number;
  /** Biome `json.formatter.expand`: `always` puts every non-empty array and object on its own lines. */
  expand?: string;
}
type BiomeFormat = {
  enabled?: boolean;
  indentStyle?: string;
  indentWidth?: number;
  lineWidth?: number;
  expand?: string;
};
type BiomeConfig = { extends?: string | string[]; formatter?: BiomeFormat; json?: { formatter?: BiomeFormat } };

function readJsonc<T>(path: string): T | null {
  const text = readText(path);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    try {
      const plain = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, str) => str ?? "");
      return JSON.parse(plain.replace(/,(\s*[}\]])/g, "$1")) as T;
    } catch {
      return null;
    }
  }
}

/** Formatter settings of a Biome config and the configs it extends (later wins). */
function biomeFormat(path: string, depth = 0): BiomeFormat | null {
  const config = readJsonc<BiomeConfig>(path);
  if (!config) return null;
  const bases = typeof config.extends === "string" ? [config.extends] : (config.extends ?? []);
  const inherited = bases
    .filter((base) => depth < 3 && /\.jsonc?$/.test(base))
    .map((base) => biomeFormat(join(dirname(path), base), depth + 1) ?? {});
  return Object.assign({}, ...inherited, config.formatter, config.json?.formatter);
}

/** The nearest `biome.json(c)` from `dir` up to the repo root (a directory with `.git`); Biome's defaults apply. */
function jsonStyle(dir: string): JsonStyle {
  for (let at = dir; ; at = dirname(at)) {
    const config = ["biome.json", "biome.jsonc"].map((name) => join(at, name)).find((file) => existsSync(file));
    const format = config ? biomeFormat(config) : null;
    if (format && format.enabled !== false) {
      const indentWidth = format.indentWidth ?? 2;
      const tab = (format.indentStyle ?? "tab") === "tab";
      return {
        indent: tab ? "\t" : " ".repeat(indentWidth),
        indentWidth,
        lineWidth: format.lineWidth ?? 80,
        expand: format.expand,
      };
    }
    if (existsSync(join(at, ".git")) || dirname(at) === at) return { indent: "  ", indentWidth: 2, lineWidth: 80 };
  }
}

/**
 * JSON in the layout Biome (and Prettier) produce: objects expanded, an array of primitives on one line when that
 * line fits the width. `JSON.stringify(v, null, 2)` expands every array, which the repo's formatter rejects.
 */
export function formatJson(value: unknown, style: JsonStyle = { indent: "  ", indentWidth: 2, lineWidth: 80 }): string {
  const inline = (v: unknown): string | null => {
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (!Array.isArray(v)) return Object.keys(v).length ? null : "{}";
    const items = v.map(inline);
    return items.every((item) => item !== null) ? `[${items.join(", ")}]` : null;
  };
  const render = (v: unknown, depth: number, used: number): string => {
    const pad = style.indent.repeat(depth + 1);
    const close = style.indent.repeat(depth);
    if (Array.isArray(v)) {
      const one = inline(v);
      const fits = style.expand !== "always" && used + (one?.length ?? 0) <= style.lineWidth;
      if (one !== null && (v.length === 0 || fits)) return one;
      const width = (depth + 1) * style.indentWidth;
      const lines = v.map((item, i) => `${pad}${render(item, depth + 1, width + (i < v.length - 1 ? 1 : 0))}`);
      return `[\n${lines.join(",\n")}\n${close}]`;
    }
    if (v !== null && typeof v === "object") {
      const entries = Object.entries(v);
      if (!entries.length) return "{}";
      const width = (depth + 1) * style.indentWidth;
      const lines = entries.map(([key, item], i) => {
        const head = `${JSON.stringify(key)}: `;
        return `${pad}${head}${render(item, depth + 1, width + head.length + (i < entries.length - 1 ? 1 : 0))}`;
      });
      return `{\n${lines.join(",\n")}\n${close}}`;
    }
    return JSON.stringify(v);
  };
  return `${render(JSON.parse(JSON.stringify(value)), 0, 0)}\n`;
}

/**
 * The Biome layout for one file. Biome formats `package.json` like npm does (every array expanded) unless the config
 * sets `json.formatter.expand`: a one-line `workspaces` array written by `update` failed the product's `biome check`.
 */
function fileStyle(path: string): JsonStyle {
  const style = jsonStyle(dirname(resolve(path)));
  if (basename(path) === "package.json" && style.expand === undefined) return { ...style, expand: "always" };
  return style;
}

/** Writes JSON in the layout of the repo's Biome config (nearest `biome.json`), so its pre-commit check passes. */
export function writeJson(path: string, value: unknown): void {
  writeText(path, formatJson(value, fileStyle(path)));
}

/** Rewrites a JSON file in the repo's Biome layout when its bytes differ (an older CLI wrote it); true when changed. */
export function normalizeJson(path: string): boolean {
  const text = readText(path);
  if (text === null) return false;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  const formatted = formatJson(value, fileStyle(path));
  if (formatted === text) return false;
  writeText(path, formatted);
  return true;
}

/** Byte-for-byte copy that keeps the executable bit. */
export function copyFile(from: string, to: string): void {
  writeText(to, readFileSync(from));
  chmodSync(to, statSync(from).mode & 0o777);
}

export function isText(data: Uint8Array): boolean {
  return !data.subarray(0, 8000).includes(0);
}

export function isEmptyDir(dir: string): boolean {
  return !existsSync(dir) || readdirSync(dir).filter((name) => name !== ".git" && name !== ".DS_Store").length === 0;
}
