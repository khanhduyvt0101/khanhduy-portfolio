#!/usr/bin/env bun
/**
 * Gate step `support-chat:csp` (owner rule 2026-12-11): every product ALWAYS allows the support chat in its security
 * headers. Scans the product's header sources (tracked files that set Content-Security-Policy / Permissions-Policy:
 * workers, server code, `_headers`, Caddyfiles, header scripts) and fails
 * when a policy misses the desk for a directive in SUPPORT_CHAT_DIRECTIVES, the desk's wss:// origin in connect-src,
 * or microphone/camera for the desk in Permissions-Policy. Code that builds its policy with `withSupportChat()` /
 * `supportChatPermissions()` (`@kit/support-chat/csp`) passes by construction.
 *
 * A file whose policy is for pages without the chat (a native app's docs view, an archived page) says so with a
 * comment containing `support-chat:csp off` and is skipped.
 *
 * The desk URL: `--desk URL`, else env KIT_SUPPORT_DESK_URL / LIBREDESK_URL, else `supportDesk: "https://…"` in
 * kit.config.ts, else a `Support desk: https://…` line in AGENTS.md (the company block). Unknown: reported, exit 0.
 *
 * Rendered headers: a policy a script builds from values at build time (`"img-src " + values['API'] + …`) is checked on
 * its OUTPUT, the real artifact. `supportDeskRender: "<command writing the header files into {out}>"` in kit.config.ts
 * (or `--render CMD`, env KIT_SUPPORT_DESK_RENDER) runs that command into a fresh empty folder; every header file it
 * writes is checked, and the repo files the command names that write a `_headers` file (the renderers) are not parsed.
 *   bun kit/core/support-chat/src/csp-check.ts [--desk URL] [--render CMD] [--root DIR] [--json]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { deskOrigin, SUPPORT_CHAT_DIRECTIVES, SUPPORT_CHAT_FEATURES } from "./csp.ts";

export interface CspGap {
  file: string;
  line: number;
  gap: string;
}

const HEADER_FILE = /Content-Security-Policy|contentSecurityPolicy|Permissions-Policy/i;
const SKIP =
  /(^|\/)(kit|node_modules|vendor|\.kit|test|tests|__tests__|fixtures|e2e)\/|\.(test|spec)\.[a-z]+$|\.(md|mdx|lock|map|png|jpe?g|svg|gif|webp|ico|pdf|woff2?)$/i;
/** Where headers are set: code, server/edge config, header files (not HTML pages, reports or fixtures). */
const SOURCE =
  /\.(ts|tsx|js|mjs|cjs|py|go|rb|php|toml|conf|ya?ml)$|(^|\/)(_headers|Caddyfile[^/]*|vercel\.json|firebase\.json|headers\.json)$/i;

/** The desk URL for this product (see the header), or null. */
export function findDesk(
  root: string,
  argv: string[] = [],
  env: Record<string, string | undefined> = process.env,
): string | null {
  const flag = argv.indexOf("--desk");
  if (flag >= 0 && argv[flag + 1]) return argv[flag + 1]!;
  const fromEnv = env.KIT_SUPPORT_DESK_URL || env.LIBREDESK_URL;
  if (fromEnv && fromEnv !== "none") return fromEnv;
  const read = (f: string) => (existsSync(join(root, f)) ? readFileSync(join(root, f), "utf8") : "");
  const cfg = read("kit.config.ts").match(/supportDesk\s*:\s*["'`](https:\/\/[^"'`\s]+)["'`]/);
  if (cfg) return cfg[1]!;
  const agents = read("AGENTS.md").match(/support desk\b[^\n]*?(https:\/\/[^\s)`'"<>]+)/i);
  return agents ? agents[1]! : null;
}

/** The render command (see the header): `--render CMD`, else KIT_SUPPORT_DESK_RENDER, else `supportDeskRender` in kit.config.ts. */
export function findRender(
  root: string,
  argv: string[] = [],
  env: Record<string, string | undefined> = process.env,
): string | null {
  const flag = argv.indexOf("--render");
  if (flag >= 0 && argv[flag + 1]) return argv[flag + 1]!;
  if (env.KIT_SUPPORT_DESK_RENDER) return env.KIT_SUPPORT_DESK_RENDER;
  const cfg = join(root, "kit.config.ts");
  const text = existsSync(cfg) ? readFileSync(cfg, "utf8") : "";
  const m = text.match(/supportDeskRender\s*:\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/);
  return m ? m[2]!.replace(/\\(["'`\\])/g, "$1") : null;
}

/** A repo file that writes a `_headers` file: its policy is checked on the rendered output when a render is set. */
export function isRenderer(text: string): boolean {
  return /["'`/]_headers["'`]/.test(text);
}

/**
 * Runs the render command with `{out}` = a fresh empty folder (also in env KIT_RENDER_OUT), cwd = the repo, and returns
 * the header files it wrote (`_headers`, Caddyfiles, headers.json, ... any file setting a policy), with their text.
 */
export function renderHeaders(
  root: string,
  command: string,
): { files: { file: string; text: string }[]; error?: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "kit-csp-render-"));
  const out = join(dir, "out");
  const run = spawnSync("bash", ["-c", command.replaceAll("{out}", `'${out.replaceAll("'", "'\\''")}'`)], {
    cwd: root,
    env: { ...process.env, KIT_RENDER_OUT: out },
    encoding: "utf8",
    timeout: 300_000,
  });
  if (run.status !== 0) {
    const tail = `${run.stderr ?? ""}${run.stdout ?? ""}`.trim().split("\n").slice(-5).join(" | ");
    return { files: [], dir, error: `render failed (exit ${run.status ?? run.signal}): ${tail}` };
  }
  const files: { file: string; text: string }[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const info = statSync(p);
      if (info.isDirectory()) walk(p);
      else if (info.size < 2_000_000 && SOURCE.test(name)) {
        const text = readFileSync(p, "utf8");
        if (HEADER_FILE.test(text)) files.push({ file: `render:${relative(out, p)}`, text });
      }
    }
  };
  walk(out);
  if (!files.length) return { files, dir, error: `render wrote no header file with a policy into {out}` };
  return { files, dir };
}

/** Repo files that set security headers. */
export function headerFiles(root: string): string[] {
  let tracked: string[] = [];
  try {
    tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 })
      .split("\0")
      .filter(Boolean);
  } catch {
    tracked = [];
  }
  // An old build sitting on disk is not the deployed policy. Build-generated policies use renderHeaders above.
  const files = tracked.filter((f) => SOURCE.test(f) && !SKIP.test(f));
  return files.filter((f) => {
    try {
      const text = readFileSync(join(root, f), "utf8");
      return text.length < 2_000_000 && HEADER_FILE.test(text) && !text.includes("support-chat:csp off");
    } catch {
      return false;
    }
  });
}

/** Gaps in one file's text (see the header). */
export function scanText(text: string, deskUrl: string, file = "-"): CspGap[] {
  // Preserve line numbers. `_headers` starts its catch-all route with `/*`, not a block comment.
  if (/\.(?:[cm]?jsx?|tsx?|go|php)$/i.test(file)) {
    text = text.replace(
      /(^|\n)([ \t]*\/\*[\s\S]*?\*\/)/g,
      (_, start: string, body: string) => start + body.replace(/[^\n]/g, " "),
    );
    text = text.replace(/^[ \t]*\/\/.*$/gm, "");
  } else {
    text = text.replace(/^[ \t]*#.*$/gm, "");
  }
  const origin = deskOrigin(deskUrl);
  const wss = origin.replace(/^https:/, "wss:");
  // identifiers bound to the desk (or its socket) in this file count as the desk where a policy names them
  const deskIds = new Set<string>();
  const wssIds = new Set<string>();
  for (const m of text.matchAll(/([A-Za-z_$][\w$]*)\s*[:=]\s*["'`](https|wss):\/\/([^"'`\s/]+)\/?["'`]/g))
    if (`https://${m[3]}` === origin) (m[2] === "wss" ? wssIds : deskIds).add(m[1]!);
  const helperCsp = /\bwithSupportChat\s*\(|\bsupportChatCsp\s*\(/.test(text);
  const helperPp = /\bsupportChatPermissions\s*\(/.test(text);
  const lines = text.split("\n");
  const gaps: CspGap[] = [];
  const has = (sources: string, wanted: "desk" | "wss") => {
    const words = sources.split(/[\s,]+/).map((w) => w.replace(/^\$\{|^\{|\}$/g, "").replace(/^\+|\+$/g, ""));
    if (words.some((w) => w === "*" || w === "https:")) return true;
    if (wanted === "wss")
      return words.some((w) => w === "wss:" || w === wss || w.startsWith(`${wss}/`) || wssIds.has(w));
    return words.some((w) => w === origin || w.startsWith(`${origin}/`) || deskIds.has(w));
  };
  const needed = new Set<string>(SUPPORT_CHAT_DIRECTIVES);
  const seen = new Set<string>();
  let fallback: { line: number; ok: boolean } | null = null;
  lines.forEach((raw, i) => {
    // string concatenation (`"… " + X + " …"`) and template holes become plain words of the policy
    const line = raw
      // a quoted key inside the expression (`values['API']`, `env["X"]`) is part of it, not the string's end
      // (its brackets and quotes become dots: they would end the directive's sources or an array element)
      .replace(
        /(["'])\s*\+\s*((?:[^"'+[\]]|\[\s*(["'])[^"']*\3\s*\])+?)\s*\+\s*["']/g,
        (_m, _q, expr: string) => ` ${expr.replace(/["'[\]\s]+/g, ".")} `,
      )
      .replace(/["']\s*\+\s*([A-Za-z_$][\w$.]*)\s*[;)]?\s*$/, " $1 ")
      .replace(/\$\{\s*([^}]+?)\s*\}/g, " $1 ");
    if (!helperCsp)
      for (const m of line.matchAll(/\b((?:default|script|style|img|media|connect|frame|font)-src)\b([^;"`\n\]]*)/g)) {
        const d = m[1]!;
        // `["connect-src 'self'", chatOrigin, ...]`: the array's other elements on this line belong to the directive
        let sources = m[2]!.replace(/'[^']*'/g, (q) => q);
        const rest = line.slice((m.index ?? 0) + m[0].length);
        if (/^["']\s*,/.test(rest)) sources += ` ${rest.split("]")[0]!.replace(/["'.]/g, " ")}`;
        if (d === "default-src") {
          const ok = has(sources, "desk");
          if (!fallback || !ok) fallback = { line: i + 1, ok };
          continue;
        }
        seen.add(d);
        if (!needed.has(d)) continue;
        if (!has(sources, "desk")) gaps.push({ file, line: i + 1, gap: d });
        else if (d === "connect-src" && !has(sources, "wss")) gaps.push({ file, line: i + 1, gap: "connect-src wss" });
      }
    if (!helperPp)
      for (const m of line.matchAll(/\b(microphone|camera)=\(([^)]*)\)/g)) {
        if (!(SUPPORT_CHAT_FEATURES as readonly string[]).includes(m[1]!)) continue;
        if (!/\*/.test(m[2]!) && !has(m[2]!.replace(/["']/g, " "), "desk"))
          gaps.push({ file, line: i + 1, gap: `Permissions-Policy ${m[1]}` });
      }
  });
  const fb = fallback as { line: number; ok: boolean } | null;
  // an API's `default-src 'none'` and nothing else (no page, no chat) is not a page policy
  const apiOnly =
    fb !== null &&
    seen.size === 0 &&
    /default-src\s+'none'\s*[;"'`]/.test(text) &&
    !/\b(script|style)-src\b/.test(text);
  if (!helperCsp && fb && !fb.ok && !apiOnly)
    for (const d of SUPPORT_CHAT_DIRECTIVES)
      if (!seen.has(d)) gaps.push({ file, line: fb.line, gap: `${d} (falls back to default-src)` });
  return gaps;
}

export function checkRepo(
  root: string,
  deskUrl: string,
  render: string | null = null,
): { files: string[]; gaps: CspGap[] } {
  let files = headerFiles(root);
  const gaps: CspGap[] = [];
  if (render) {
    const rendered = renderHeaders(root, render);
    try {
      // the renderers the command runs are proven by what they wrote (a failed render is the gap, not their source
      // text); other files that write headers are still parsed
      const runs = (f: string) => render.includes(f) || render.includes(basename(f));
      files = files.filter((f) => !(runs(f) && isRenderer(readFileSync(join(root, f), "utf8"))));
      if (rendered.error) gaps.push({ file: "render", line: 0, gap: rendered.error });
      else {
        for (const r of rendered.files) gaps.push(...scanText(r.text, deskUrl, r.file));
        files.push(...rendered.files.map((r) => r.file));
      }
    } finally {
      rmSync(rendered.dir, { recursive: true, force: true });
    }
  }
  for (const f of files)
    if (!f.startsWith("render:")) gaps.push(...scanText(readFileSync(join(root, f), "utf8"), deskUrl, f));
  return { files, gaps };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const r = argv.indexOf("--root");
  const root = r >= 0 && argv[r + 1] ? argv[r + 1]! : process.cwd();
  const desk = findDesk(root, argv);
  if (!desk) {
    console.log(
      "support-chat:csp: desk URL unknown (set KIT_SUPPORT_DESK_URL, `supportDesk` in kit.config.ts or a `Support desk: https://…` line in AGENTS.md); nothing checked",
    );
    process.exit(0);
  }
  const { files, gaps } = checkRepo(root, desk, findRender(root, argv));
  if (argv.includes("--json")) console.log(JSON.stringify({ desk: deskOrigin(desk), files, gaps }));
  else if (!gaps.length)
    console.log(`support-chat:csp: ${files.length} header source(s) allow the support chat (${deskOrigin(desk)})`);
  else {
    console.log(`support-chat:csp: the support chat (${deskOrigin(desk)}) is not allowed by:`);
    for (const g of gaps) console.log(`  ${g.file}:${g.line}  ${g.gap}`);
    console.log(
      "Fix: build the policy with withSupportChat() / supportChatPermissions() from kit/core/support-chat/src/csp.ts, or add the desk to each directive (docs/standards/support.md).",
    );
  }
  process.exit(gaps.length ? 1 : 0);
}
