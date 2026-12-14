/**
 * What a product's security headers must allow for the support chat (owner rule 2026-12-11: every product ALWAYS
 * allows the chat component; a strict policy once left the loading panel unstyled). Use these instead of listing the
 * desk by hand; the gate step `support-chat:csp` (`csp-check.ts`) fails a product whose policy misses one.
 *
 *   import { supportChatCsp, withSupportChat, supportChatPermissions } from "@kit/support-chat/csp";
 *   const csp = withSupportChat("default-src 'none'; script-src 'self'; style-src 'self'", deskUrl);
 *   headers["Permissions-Policy"] = supportChatPermissions(deskUrl, "geolocation=()");
 *
 * Sites without TypeScript copy the snippet from docs/standards/support.md.
 */

/** Directives the chat needs: SDK script, panel styles (CSSOM, but a stylesheet may follow), logo/avatars, voice
 *  notes and media, config/session calls and the live socket, the chat frame, fonts. */
export const SUPPORT_CHAT_DIRECTIVES = [
  "script-src",
  "style-src",
  "img-src",
  "media-src",
  "connect-src",
  "frame-src",
  "font-src",
] as const;

/** Features the chat frame asks for (voice notes, camera capture). */
export const SUPPORT_CHAT_FEATURES = ["microphone", "camera"] as const;

/** The desk's origin (`https://desk.example.com`) from its URL; throws on anything that is not an https URL. */
export function deskOrigin(deskUrl: string): string {
  const u = new URL(deskUrl);
  if (u.protocol !== "https:" && u.hostname !== "localhost")
    throw new Error(`support chat desk must be https: ${deskUrl}`);
  return u.origin;
}

/** Directive -> sources the chat adds (the socket's wss:// origin goes with connect-src). */
export function supportChatCsp(deskUrl: string): Record<(typeof SUPPORT_CHAT_DIRECTIVES)[number], string[]> {
  const origin = deskOrigin(deskUrl);
  const out = {} as Record<(typeof SUPPORT_CHAT_DIRECTIVES)[number], string[]>;
  for (const d of SUPPORT_CHAT_DIRECTIVES) out[d] = [origin];
  out["connect-src"].push(origin.replace(/^https:/, "wss:"));
  return out;
}

const parse = (csp: string): [string, string[]][] =>
  csp
    .split(";")
    .map((part) => part.trim().split(/\s+/).filter(Boolean))
    .filter((words) => words.length > 0)
    .map((words) => [words[0]!.toLowerCase(), words.slice(1)]);

/**
 * The policy with the chat's sources added. A needed directive the policy lacks is created from `default-src` (so it
 * keeps falling back to the same sources plus the desk's); `'none'` is dropped where a source is added. Directives
 * allowing everything (`*`, `https:`) are left as they are.
 */
export function withSupportChat(csp: string, deskUrl: string): string {
  const add = supportChatCsp(deskUrl);
  const dirs = parse(csp);
  const fallback = dirs.find(([d]) => d === "default-src")?.[1];
  for (const d of SUPPORT_CHAT_DIRECTIVES) {
    let entry = dirs.find(([name]) => name === d);
    if (!entry) {
      if (!fallback) continue; // nothing restricts it
      entry = [d, [...fallback]];
      dirs.push(entry);
    }
    if (entry[1].some((s) => s === "*" || s === "https:")) continue;
    entry[1] = entry[1].filter((s) => s !== "'none'");
    for (const s of add[d]) if (!entry[1].includes(s)) entry[1].push(s);
  }
  return dirs.map(([d, s]) => [d, ...s].join(" ")).join("; ");
}

/** Permissions-Policy value: microphone and camera allowed for this page and the desk, plus the product's own rules
 *  (features the chat needs are taken from here, the rest kept as written). */
export function supportChatPermissions(deskUrl: string, rest = ""): string {
  const origin = deskOrigin(deskUrl);
  const own = rest
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && !SUPPORT_CHAT_FEATURES.some((f) => s.startsWith(`${f}=`)));
  return [...SUPPORT_CHAT_FEATURES.map((f) => `${f}=(self "${origin}")`), ...own].join(", ");
}

/** What a policy misses for the chat (empty = fine): `style-src`, `connect-src wss`, `Permissions-Policy camera`. */
export function supportChatGaps(deskUrl: string, csp: string | null, permissions: string | null = null): string[] {
  const origin = deskOrigin(deskUrl);
  const gaps: string[] = [];
  if (csp) {
    const dirs = new Map(parse(csp));
    const fallback = dirs.get("default-src");
    for (const d of SUPPORT_CHAT_DIRECTIVES) {
      const src = dirs.get(d) ?? fallback;
      if (!src || src.some((s) => s === "*" || s === "https:")) continue;
      if (!src.some((s) => s === origin || s === `${origin}/` || s.startsWith(`${origin}/`))) gaps.push(d);
      else if (d === "connect-src") {
        const wss = origin.replace(/^https:/, "wss:");
        if (!src.some((s) => s === wss || s === "wss:" || s.startsWith(`${wss}/`))) gaps.push("connect-src wss");
      }
    }
  }
  if (permissions)
    for (const f of SUPPORT_CHAT_FEATURES) {
      const m = permissions.match(new RegExp(`(?:^|[,\\s])${f}=\\(([^)]*)\\)`));
      if (m && !/\*/.test(m[1]!) && !m[1]!.includes(origin)) gaps.push(`Permissions-Policy ${f}`);
    }
  return gaps;
}
