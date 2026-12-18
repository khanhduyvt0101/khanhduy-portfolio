import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { readText } from "../fsx.ts";
import type { Manifest } from "../manifest.ts";
import { countLines } from "../sources.ts";
import type { Finding } from "./doctor.ts";

/** `docs/standards/working-style.md` rule 23: the product's cross-package lessons file stays short. */
export const LESSONS_MAX_LINES = 60;

export function checkLessons(root: string, findings: Finding[]): void {
  const text = readText(join(root, "docs/lessons.md"));
  const lines = text === null ? 0 : countLines(text);
  if (lines > LESSONS_MAX_LINES)
    findings.push({
      id: "lessons-too-long",
      severity: "warn",
      path: "docs/lessons.md",
      message: `${lines} lines; the cap is ${LESSONS_MAX_LINES}: prune stale lines, move repeated ones to a package AGENTS.md or skill`,
    });
}

/** Text from the `(` at `open` to its matching `)`, without either; the rest of the text when unbalanced. */
function inParens(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

/**
 * Per Drizzle SQLite table: the columns a lookup can start from (primary key, `.unique()`, first column of an index)
 * and the full column list of each composite index (to name the leading column a query must also pin).
 */
function indexedColumns(schema: string): Map<string, { leading: Set<string>; composite: string[][] }> {
  const tables = new Map<string, { leading: Set<string>; composite: string[][] }>();
  for (const match of schema.matchAll(/const\s+(\w+)\s*=\s*sqliteTable\s*\(/g)) {
    const body = inParens(schema, (match.index ?? 0) + match[0].length - 1);
    const leading = new Set<string>();
    const composite: string[][] = [];
    for (const column of body.matchAll(/(\w+)\s*:\s*\w+\(\s*["'][^"']*["'][^\n]*(?:\n\s*\.[^\n]*)*/g))
      if (/\.(primaryKey|unique)\(/.test(column[0])) leading.add(column[1] ?? "");
    for (const on of body.matchAll(/(?:\.on\s*\(|columns\s*:\s*\[)([^)\]]*)/g)) {
      const cols = [...(on[1] ?? "").matchAll(/\w+\.(\w+)/g)].map((m) => m[1] ?? "");
      if (cols[0]) leading.add(cols[0]);
      if (cols.length > 1) composite.push(cols);
    }
    tables.set(match[1] ?? "", { leading, composite });
  }
  return tables;
}

/**
 * The where clause plus the conditions it names by variable: `const who = cond ? eq(t.a, x) : eq(t.b, y);
 * .where(and(who, eq(t.day, d)))` filters on `a` or `b` as well as `day`.
 */
function withNamedConditions(code: string, clause: string): string {
  const names = new Set([...clause.matchAll(/(?<![.\w])([A-Za-z_$][\w$]*)\b(?!\s*[.(:])/g)].map((m) => m[1] ?? ""));
  let out = clause;
  for (const name of names) {
    const bound = new RegExp(`\\b(?:const|let)\\s+${name.replace(/\$/g, "\\$")}\\s*=([^;]*)`).exec(code)?.[1];
    if (bound?.includes("eq(")) out += `\n${bound}`;
  }
  return out;
}

const SOURCE = /\.(ts|tsx)$/;
const NOT_QUERY = /(\.test\.ts|\.d\.ts)$|(^|\/)(test|tests|drizzle)\//;

/**
 * `docs/standards/storage.md` rule 6, cheaply: in a package with a Drizzle SQLite schema, a `.where(...)` that
 * filters a table only with `eq(table.column, ...)` on columns that no index, unique constraint or primary key
 * starts with scans the table. A clause that also matches an indexed column of the same table is fine.
 */
export function checkIndexes(root: string, files: string[], findings: Finding[]): void {
  const schemas = files.filter((file) => /(^|\/)[^/]*schema[^/]*\.ts$/.test(file) && !NOT_QUERY.test(file));
  const reported = new Set<string>();
  for (const schemaFile of schemas) {
    const schema = readText(join(root, schemaFile)) ?? "";
    if (!schema.includes("drizzle-orm/sqlite-core")) continue;
    const tables = indexedColumns(schema);
    let dir = dirname(schemaFile);
    while (dir !== "." && !existsSync(join(root, dir, "package.json"))) dir = dirname(dir);
    const sources = files.filter((file) => (dir === "." || file.startsWith(`${dir}/`)) && SOURCE.test(file));
    for (const file of sources.filter((f) => !NOT_QUERY.test(f))) {
      const code = readText(join(root, file)) ?? "";
      for (const where of code.matchAll(/\.where\s*\(/g)) {
        const clause = withNamedConditions(code, inParens(code, (where.index ?? 0) + where[0].length - 1));
        const byTable = new Map<string, string[]>();
        for (const [, table = "", column = ""] of clause.matchAll(/\beq\(\s*(\w+)\.(\w+)\b/g))
          if (tables.has(table)) byTable.set(table, [...(byTable.get(table) ?? []), column]);
        for (const [table, columns] of byTable) {
          // Served when an index (or key) starts with an eq-pinned column; a composite index helps only through its
          // leading column, so a column that sits later in one is not enough on its own.
          const info = tables.get(table);
          if (columns.some((column) => info?.leading.has(column))) continue;
          const key = `${table}.${columns[0]}`;
          if (reported.has(key)) continue;
          reported.add(key);
          const later = info?.composite.find((cols) => cols.slice(1).includes(columns[0] ?? ""));
          findings.push({
            id: "index-missing",
            severity: "warn",
            path: schemaFile,
            message: `${key} is filtered with eq() in ${file} but no index, unique constraint or primary key starts with it${later ? ` (the index on ${later.join(", ")} helps only when the same where also pins ${later[0]})` : ""} (docs/standards/storage.md rule 6)`,
          });
        }
      }
    }
  }
}

/** Packs whose releases are signed with keys the product must renew (store or update-feed signing). */
export const SIGNED_PLATFORMS = ["ios", "android", "mac", "windows", "linux"];
export const SIGNING_KEYS_FILE = "docs/signing-keys.md";
/** Days before an expiry date that `kit doctor` starts warning (skill kit-app-release, "Identities and keys"). */
export const KEY_WARN_DAYS = 30;

/**
 * The product's signing-key table (skill kit-app-release: name, kind, where the private part lives, who renews,
 * expiry, backup; names only, never values): present for every signed platform, an `Expires` cell per row
 * (`YYYY-MM-DD` or `never`), and no key past or within KEY_WARN_DAYS of its expiry.
 */
export function checkSigningKeys(root: string, manifest: Manifest, findings: Finding[], now = new Date()): void {
  const signed = SIGNED_PLATFORMS.filter((p) => manifest.platforms[p]);
  if (signed.length === 0) return;
  const text = readText(join(root, SIGNING_KEYS_FILE));
  const path = SIGNING_KEYS_FILE;
  if (text === null) {
    findings.push({
      id: "signing-keys-missing",
      severity: "warn",
      path,
      message: `${signed.join(", ")} releases are signed: keep a table of every key (Name | Kind | Private part | Renews | Expires | Backup; names only) so expiries are warned about`,
    });
    return;
  }
  // the first table whose header has an Expires column; code fences and other tables are not key rows
  const strip = (c: string) => c.replace(/[`*_]/g, "").trim();
  const cells = (l: string) =>
    l
      .trim()
      .replace(/^\||\|$/g, "")
      .split(/(?<!\\)\|/)
      .map(strip);
  const isRow = (l: string) => /^\s*\|/.test(l);
  const isRule = (l: string) => /^\s*\|[\s:|-]+\|\s*$/.test(l);
  const lines = text.split("\n");
  let rows: string[] = [];
  let col = -1;
  let fenced = false;
  for (let i = 0; i < lines.length && col < 0; i++) {
    const l = lines[i] ?? "";
    if (/^\s*```/.test(l)) fenced = !fenced;
    if (fenced || !isRow(l) || isRule(l)) continue;
    const at = cells(l).findIndex((c) => c.toLowerCase().startsWith("expir"));
    if (at < 0) continue;
    col = at;
    for (let j = i + 1; j < lines.length && isRow(lines[j] ?? ""); j++)
      if (!isRule(lines[j] ?? "")) rows.push(lines[j] ?? "");
  }
  if (col < 0) {
    findings.push({ id: "signing-keys-table", severity: "warn", path, message: "no table with an Expires column" });
    return;
  }
  const day = 86_400_000;
  for (const row of rows) {
    const c = cells(row);
    const name = c[0] || "?";
    const value = (c[col] ?? "").replace(/`/g, "");
    if (/^never\b/i.test(value)) continue;
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(value);
    if (!m) {
      findings.push({
        id: "signing-key-expiry-unknown",
        severity: "warn",
        path,
        message: `${name}: Expires '${value || "(empty)"}' is not YYYY-MM-DD or never`,
      });
      continue;
    }
    const at = Date.parse(`${m[1]}T00:00:00Z`);
    if (Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== m[1]) {
      findings.push({
        id: "signing-key-expiry-unknown",
        severity: "warn",
        path,
        message: `${name}: ${m[1]} is no date`,
      });
      continue;
    }
    // valid through its expiry day (any time zone): expired from the day after
    const left = Math.floor((at - now.getTime()) / day);
    if (now.getTime() >= at + 2 * day)
      findings.push({
        id: "signing-key-expired",
        severity: "error",
        path,
        message: `${name} expired on ${m[1]}: renew it (add the new key before removing the old one) and update the table`,
      });
    else if (left < KEY_WARN_DAYS)
      findings.push({
        id: "signing-key-expiring",
        severity: "warn",
        path,
        message: `${name} expires on ${m[1]} (in ${left} days): renew it before then`,
      });
  }
}
