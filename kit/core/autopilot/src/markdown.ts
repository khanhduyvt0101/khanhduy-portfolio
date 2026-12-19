/**
 * Markdown as mail: the markdown people and agents write (release notes, support answers, replies) turned into
 * email-safe HTML with inline CSS, and into a clean plain-text part, so no mail ever shows `**`, `##`, `[x](y)`,
 * backticks or `- ` bullets as raw text. No dependency: Workers, Bun and Node.
 *
 * Supported: `#`-`######` headings, paragraphs, `-` `*` `+` and `1.` lists (wrapped and indented lines join their
 * item, an indented bullet is a sub-item), `>` quotes, fenced code, `---` rules, `**bold**`, `__bold__`, `*italic*`,
 * `` `code` ``, `[text](https://...)` and bare https links. Anything else stays text, escaped: a mail never carries
 * HTML from its markdown. Links only for http(s) and mailto targets.
 *
 * Canonical file: `core/email/src/markdown.ts`. Services that ship alone keep a byte-identical copy (test
 * `core/email/markdown.test.ts` checks every copy).
 */

export type MarkdownBlock =
  | { kind: "heading"; level: number; text: string }
  | { kind: "paragraph"; lines: string[] }
  | { kind: "list"; ordered: boolean; start: number; items: { text: string[]; depth: number }[] }
  | { kind: "quote"; lines: string[] }
  | { kind: "code"; text: string }
  | { kind: "rule" };

export interface MarkdownMailStyle {
  /** body text colour */
  color: string;
  /** quotes, rules */
  muted: string;
  link: string;
  codeBackground: string;
  font: string;
  mono: string;
  /** body size in px */
  fontSize: number;
  /** body line height in px */
  lineHeight: number;
}

export interface MarkdownMailOptions {
  /** A single newline inside a paragraph or item is a line break (chat answers, hand-written replies). Default false:
   * wrapped lines join with a space (notes files wrapped at a column). */
  breaks?: boolean | undefined;
  style?: Partial<MarkdownMailStyle> | undefined;
  /** Class names a layout's `@media (prefers-color-scheme: dark)` CSS can restyle (inline styles win otherwise). */
  classes?: Partial<Record<"text" | "muted" | "link" | "code", string>> | undefined;
  /** Size of the first heading level shown (`#` and `##` share it), px. Default fontSize + 3. */
  headingSize?: number | undefined;
}

export const defaultMarkdownStyle: MarkdownMailStyle = {
  color: "#111827",
  muted: "#6b7280",
  link: "#111827",
  codeBackground: "#f1f3f5",
  font: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
  mono: "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace",
  fontSize: 16,
  lineHeight: 25,
};

const BULLET = /^(\s*)([-*+]|(\d{1,3})[.)])\s+(.*)$/;
const FENCE = /^\s{0,3}(```|~~~)/;

/** Splits markdown into blocks (see the file comment for what is understood). */
export function parseMarkdown(markdown: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let open: MarkdownBlock | null = null;
  const close = () => {
    if (open) blocks.push(open);
    open = null;
  };
  const lines = markdown.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = (lines[i] ?? "").trimEnd();
    const line = raw.trim();
    if (FENCE.test(raw)) {
      close();
      const fence = (FENCE.exec(raw)?.[1] ?? "```").slice(0, 3);
      const body: string[] = [];
      for (i++; i < lines.length && !(lines[i] ?? "").trim().startsWith(fence); i++) body.push(lines[i] ?? "");
      blocks.push({ kind: "code", text: body.join("\n").replace(/\s+$/, "") });
      continue;
    }
    if (!line) {
      // a blank line ends a paragraph or quote; a list goes on when the next line is another item of it
      if (open?.kind === "list" && BULLET.test(lines[i + 1] ?? "")) continue;
      close();
      continue;
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
    if (heading && !/^\s{4,}/.test(raw)) {
      close();
      blocks.push({ kind: "heading", level: heading[1]?.length ?? 2, text: heading[2] ?? "" });
      continue;
    }
    if (/^([-*_])(\s*\1){2,}$/.test(line)) {
      close();
      blocks.push({ kind: "rule" });
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      if (open?.kind !== "quote") {
        close();
        open = { kind: "quote", lines: [] };
      }
      open.lines.push(quote[1] ?? "");
      continue;
    }
    const item = BULLET.exec(raw);
    if (item) {
      const ordered = item[3] !== undefined;
      const depth = Math.min(3, Math.floor((item[1]?.length ?? 0) / 2));
      if (open?.kind !== "list" || (depth === 0 && open.ordered !== ordered)) {
        close();
        open = { kind: "list", ordered, start: ordered ? Number(item[3]) : 1, items: [] };
      }
      open.items.push({ text: [item[4] ?? ""], depth });
      continue;
    }
    if (open?.kind === "list" && /^\s+/.test(raw)) {
      open.items[open.items.length - 1]?.text.push(line);
      continue;
    }
    if (open?.kind !== "paragraph") {
      close();
      open = { kind: "paragraph", lines: [] };
    }
    open.lines.push(line);
  }
  close();
  return blocks;
}

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c] ?? c);

const INLINE =
  /`([^`\n]+)`|\*\*(?=\S)(.+?\S)\*\*|__(?=\S)(.+?\S)__|(?<![\w*])\*(?=[^\s*])([^*\n]*[^\s*])\*(?![\w*])|(?<![\w_])_(?=[^\s_])([^_\n]*[^\s_])_(?![\w_])|\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "em"; children: Inline[] }
  | { kind: "link"; href: string; children: Inline[] };

function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ kind: "text", text: text.slice(last, at) });
    if (m[1] !== undefined) out.push({ kind: "code", text: m[1] });
    else if (m[2] !== undefined || m[3] !== undefined)
      out.push({ kind: "strong", children: parseInline(m[2] ?? m[3] ?? "") });
    else if (m[4] !== undefined || m[5] !== undefined)
      out.push({ kind: "em", children: parseInline(m[4] ?? m[5] ?? "") });
    else if (m[6] !== undefined) out.push({ kind: "link", href: m[7] ?? "", children: parseInline(m[6]) });
    else out.push({ kind: "link", href: m[8] ?? "", children: [{ kind: "text", text: m[8] ?? "" }] });
    last = at + m[0].length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

const plainOf = (nodes: Inline[]): string =>
  nodes.map((n) => ("children" in n ? plainOf(n.children) : n.text)).join("");

/** One line of inline markdown as plain text: `code` -> code, **b** -> b, *i* / _i_ -> i,
 * [text](url) -> text (url). */
export function inlineToText(text: string): string {
  const walk = (nodes: Inline[]): string =>
    nodes
      .map((n) => {
        if (n.kind === "text" || n.kind === "code") return n.text;
        if (n.kind === "link") {
          const label = plainOf(n.children);
          const href = n.href.replace(/^mailto:/, "");
          return label === n.href || label === href ? href : `${walk(n.children)} (${href})`;
        }
        return walk(n.children);
      })
      .join("");
  return walk(parseInline(text));
}

const css = (o: Record<string, string | number | undefined>) =>
  Object.entries(o)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}:${typeof v === "number" ? `${v}px` : v}`)
    .join(";");

const cls = (name: string | undefined) => (name ? ` class="${escapeHtml(name)}"` : "");

/** Markdown as an email-safe HTML fragment (inline CSS; no `<html>`/`<body>`): put it in the mail's layout. */
export function markdownToHtml(markdown: string, o: MarkdownMailOptions = {}): string {
  const s = { ...defaultMarkdownStyle, ...(o.style ?? {}) };
  const c = o.classes ?? {};
  const body = { color: s.color, fontFamily: s.font, fontSize: s.fontSize, lineHeight: s.lineHeight };
  const inline = (nodes: Inline[]): string =>
    nodes
      .map((n) => {
        if (n.kind === "text") return escapeHtml(n.text);
        if (n.kind === "code")
          return `<code${cls(c.code)} style="${css({ backgroundColor: s.codeBackground, borderRadius: 4, color: s.color, fontFamily: s.mono, fontSize: "0.9em", padding: "1px 4px", wordBreak: "break-word" })}">${escapeHtml(n.text)}</code>`;
        if (n.kind === "strong") return `<strong style="font-weight:700">${inline(n.children)}</strong>`;
        if (n.kind === "em") return `<em>${inline(n.children)}</em>`;
        return `<a href="${escapeHtml(n.href)}"${cls(c.link)} style="${css({ color: s.link, textDecoration: "underline", wordBreak: "break-word" })}">${inline(n.children)}</a>`;
      })
      .join("");
  const lines = (parts: string[]) =>
    o.breaks ? parts.map((p) => inline(parseInline(p))).join("<br>") : inline(parseInline(parts.join(" ")));
  const head = o.headingSize ?? s.fontSize + 3;
  return parseMarkdown(markdown)
    .map((b, index) => {
      if (b.kind === "heading") {
        const size = b.level <= 2 ? head : s.fontSize;
        return `<p${cls(c.text)} style="${css({ ...body, fontSize: size, fontWeight: 700, lineHeight: size + 8, margin: index === 0 ? "0 0 8px" : "20px 0 8px" })}">${inline(parseInline(b.text))}</p>`;
      }
      if (b.kind === "paragraph")
        return `<p${cls(c.text)} style="${css({ ...body, margin: "0 0 14px" })}">${lines(b.lines)}</p>`;
      if (b.kind === "quote")
        return `<blockquote${cls(c.muted)} style="${css({ ...body, color: s.muted, borderLeft: `3px solid ${s.codeBackground}`, margin: "0 0 14px", padding: "2px 0 2px 12px" })}">${lines(b.lines)}</blockquote>`;
      if (b.kind === "code")
        return `<pre${cls(c.code)} style="${css({ backgroundColor: s.codeBackground, borderRadius: 6, color: s.color, fontFamily: s.mono, fontSize: s.fontSize - 2, lineHeight: s.lineHeight - 4, margin: "0 0 14px", padding: "10px 12px", whiteSpace: "pre-wrap", wordBreak: "break-word" })}">${escapeHtml(b.text)}</pre>`;
      if (b.kind === "rule")
        return `<hr style="${css({ border: 0, borderTop: `1px solid ${s.codeBackground}`, margin: "16px 0" })}">`;
      const tag = b.ordered ? "ol" : "ul";
      const start = b.ordered && b.start !== 1 ? ` start="${b.start}"` : "";
      const items = b.items
        .map(
          (it) =>
            `<li${cls(c.text)} style="${css({ ...body, margin: "0 0 6px", marginLeft: it.depth ? it.depth * 20 : undefined, listStyleType: it.depth && !b.ordered ? "circle" : undefined })}">${lines(it.text)}</li>`,
        )
        .join("");
      return `<${tag}${start} style="${css({ margin: "0 0 14px", padding: "0 0 0 22px" })}">${items}</${tag}>`;
    })
    .join("\n");
}

/** Markdown as a clean plain-text part: no `**`, `#` or `[x](y)`; lists keep `- ` / `1. `, links read `text (url)`. */
export function markdownToText(markdown: string, o: { breaks?: boolean | undefined } = {}): string {
  const join = (parts: string[]) => (o.breaks ? parts.map(inlineToText).join("\n") : inlineToText(parts.join(" ")));
  return parseMarkdown(markdown)
    .map((b) => {
      if (b.kind === "heading") return inlineToText(b.text);
      if (b.kind === "paragraph") return join(b.lines);
      if (b.kind === "quote") return join(b.lines).replace(/^/gm, "> ");
      if (b.kind === "code") return b.text.replace(/^/gm, "    ");
      if (b.kind === "rule") return "----";
      let n = b.start;
      return b.items
        .map((it) => `${"  ".repeat(it.depth)}${b.ordered ? `${n++}.` : "-"} ${join(it.text).replace(/\n/g, "\n  ")}`)
        .join("\n");
    })
    .join("\n\n");
}

/** True when a text still shows markdown a reader would see raw (a check for tests and previews). */
export function hasRawMarkdown(text: string): boolean {
  return /\*\*\S|`[^`\n]+`|\[[^\]\n]+\]\((https?:|mailto:)|^#{1,6}\s/m.test(text);
}
