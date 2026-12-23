/**
 * app-security.md row 47: `/.well-known/security.txt` is rendered per request with `Expires` under a year (the web
 * pack route `website/app/routes/security-txt.ts`). A tracked static `security.txt`, or source that hard-codes its
 * `Expires` date (or ties it to a calendar year, which runs up to two years out), ages out or breaks the RFC 9116
 * one-year rule without any test noticing until it is too late. Every gate refuses it, `kit doctor` reports it.
 *
 * Looked at: tracked files outside the vendored `kit/`, tests and fixtures. A file named `security.txt` always
 * counts; a source file counts when its path or text mentions security.txt and has an `Expires` line with a literal date from 2020
 * on or a `FullYear(` call (a Go time layout such as `2006-01-02` is a format, not a date).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { listFiles } from "../../gates/src/index.ts";

const SOURCE = /\.(?:[cm]?[jt]sx?|html?|txt|toml|ya?ml|jsonc|conf)$|(?:^|\/)(?:Caddyfile|_headers)$/;
const SKIP = /^kit\/|(?:^|\/)(?:node_modules|test|tests|__tests__|fixtures?|e2e)\/|\.(?:test|spec)\.[^/]+$/;
const MENTION = /security[._-]?txt/i;
const FIXED = /expires[^\n]*(?:\b20[2-9]\d-[01]\d-[0-3]\d|FullYear\s*\()/i;
const MAX_BYTES = 512 * 1024;

export interface FixedSecurityTxt {
  path: string;
  why: "static-file" | "fixed-expires";
}

/** The offending files among `files` (repo-relative); `read` returns a file's text or null. */
export function findFixedSecurityTxt(files: string[], read: (path: string) => string | null): FixedSecurityTxt[] {
  const found: FixedSecurityTxt[] = [];
  for (const path of files) {
    if (SKIP.test(path)) continue;
    if (/(?:^|\/)security\.txt$/i.test(path)) {
      found.push({ path, why: "static-file" });
      continue;
    }
    if (!SOURCE.test(path)) continue;
    const text = read(path);
    if (text && (MENTION.test(path) || MENTION.test(text)) && FIXED.test(text))
      found.push({ path, why: "fixed-expires" });
  }
  return found;
}

/** A file's text, or null when missing, unreadable (a directory, a dangling link) or over 512 KiB. */
export function readSmallText(path: string): string | null {
  try {
    const buf = readFileSync(path);
    return buf.length > MAX_BYTES ? null : buf.toString("utf8");
  } catch {
    return null;
  }
}

/** Files of `root` (tracked and new, not ignored) that would serve a security.txt with a fixed `Expires`. */
export function fixedSecurityTxt(root: string): FixedSecurityTxt[] {
  return findFixedSecurityTxt(listFiles(root), (path) => readSmallText(join(root, path)));
}

/** One line for the gate or doctor: what is wrong and what to do; null when clean. */
export function fixedSecurityTxtMessage(found: FixedSecurityTxt[]): string | null {
  if (!found.length) return null;
  const names = found.map((f) => `${f.path} (${f.why === "static-file" ? "static file" : "fixed Expires"})`);
  return (
    `security.txt with a fixed Expires: ${names.join(", ")}. Render /.well-known/security.txt per request with ` +
    "Expires under a year, like the web pack route website/app/routes/security-txt.ts (app-security.md row 47)"
  );
}
