import type { Exec } from "./types.ts";
import { isTestFile } from "./untrusted.ts";

// What the owner-money hold reads when a change touches a pricing file (`review-paths.ts`). Two questions, answered from
// the git blobs only, never from what the authoring session says about its own change:
//   1. is every edit of the pricing file one of the few forms below, none of which can carry a price? (an allowlist)
//   2. does the rest of the same change stay clear of money words and numbers? (`mentionsMoney`)
// Anything else, and anything that cannot be read, still waits for the owner. A new form belongs here only when it is
// provable on the text alone; "looks harmless" is not a form.

/** Script modules only: in JSON, SQL, YAML or Markdown every edit is data or copy. */
const MODULE = /\.(tsx?|jsx?|mts|mjs)$/i;
/**
 * A route with no data. The `;` is required: without it a next line that starts with `(` or `[` joins the arrow function
 * and never runs.
 */
const EMPTY_LOADER = "export const loader = () => null;";
const IMPORT_LINE = /^import\s(?:[\w$*\s{},]+\sfrom\s)?(["'])[^"'\\]+\1;?$/;
const IMPORT_OPEN = /^import\s[\w$\s,]*\{[\w$\s,]*$/;
const IMPORT_MIDDLE = /^[\w$\s,]*$/;
const IMPORT_CLOSE = /^\}\sfrom\s(["'])[^"'\\]+\1;?$/;
/** A comment that is the whole line. With an `@` or `#` it may instruct a compiler or bundler (`#__PURE__`): that is code. */
const COMMENT = /^(?:\/\/[^@#]*|\/\*(?:(?!\*\/)[^@#])*\*\/)$/;
/** Line ends other than `\n` end a `//` comment for the compiler while the text still reads as one line. */
const ODD_LINE_END = /[\r\u2028\u2029]/;

interface Parts {
  /** the module without the comments, blank lines and empty loader of its import block */
  code: string;
  loaders: number;
}

/**
 * Splits off the import block at the top of a module. Only there is a line surely a statement or a comment: further down
 * the same text can sit in JSX or in a template string and be copy a visitor reads.
 */
function parts(src: string): Parts {
  const lines = src.split("\n");
  const code: string[] = [];
  let loaders = 0;
  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line === EMPTY_LOADER && code.length) {
      loaders++;
      continue;
    }
    if (line === "" || COMMENT.test(line)) continue;
    if (IMPORT_LINE.test(line)) {
      code.push(line);
      continue;
    }
    if (!IMPORT_OPEN.test(line)) break;
    let end = i + 1;
    while (end < lines.length && IMPORT_MIDDLE.test(lines[end] as string)) end++;
    if (!IMPORT_CLOSE.test(lines[end] ?? "")) break;
    code.push(...lines.slice(i, end + 1));
    i = end;
  }
  return { code: [...code, ...lines.slice(i)].join("\n"), loaders };
}

/**
 * Heading levels of JSX tags, made equal: they change neither a value nor a word on the page. Not in a module that has a
 * bare `h1`..`h6` (there `a <h1` can be a comparison with a variable) or quotes a tag (a string is a value).
 */
const anyHeading = (code: string): string =>
  /(?<!<\/?)\bh[1-6]\b|["'`]<\/?h[1-6]\b/.test(code) ? code : code.replace(/<(\/?)h[1-6](?=[\s>])/g, "<$1h#");

/** True when every edit of a pricing module is one of the forms above: it cannot have changed a price or its wording. */
export function harmlessPricingEdit(file: string, before: string, after: string): boolean {
  if (!MODULE.test(file) || ODD_LINE_END.test(before) || ODD_LINE_END.test(after)) return false;
  const a = parts(before);
  const b = parts(after);
  if (anyHeading(a.code) !== anyHeading(b.code)) return false;
  if (a.loaders === b.loaders) return true;
  // Only a page (`export default`) without any loader may gain the empty one: it would replace data the page shows
  // (`export *` can hide a loader), and in a plain data module it is one more export for whoever lists them.
  return (
    a.loaders === 0 && b.loaders === 1 && /^export default /m.test(b.code) && !/loader|export\s*[*/]/i.test(b.code)
  );
}

const MONEY_WORDS =
  /[$€£¥₫₩₹฿]|\b(?:usd|eur|gbp|vnd|jpy|cents?)\b|pric(?:e|ing)|\bplans?\b|tier|trial|billing|\bbill(?:ed|s)?\b|subscri|checkout|stripe|paddle|revenuecat|coupon|promo|discount|refund|entitlement|quota|\blimits?\b|lifetime|\boffers?\b|\bfree\b|\bpaid\b|\bpay(?:s|ment|ments|wall)?\b|upgrade|\bpro\b|premium|(?:^|[^\p{L}])(?:giá|gói|dùng thử|miễn phí|thanh toán|hoàn tiền|giảm giá)(?![\p{L}])/iu;
/** Camel case and snake case hide a word from `\b` (`trialDays`, `PLAN_LIMITS`). */
const words = (line: string) => `${line} ${line.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ")}`;
const NUMBER = /(?<![\p{L}_][-.]?|\d)\d[\d.,_]*/gu;

/**
 * Does another file of the same change edit a line that names money, or change or move any number? A tripwire, no proof:
 * a price edited next door keeps the hold its pricing file raised.
 */
export function mentionsMoney(before: string, after: string): boolean {
  const left = new Map<string, number>();
  for (const l of before.split("\n")) left.set(l, (left.get(l) ?? 0) + 1);
  const added: string[] = [];
  for (const l of after.split("\n")) {
    const n = left.get(l) ?? 0;
    if (n) left.set(l, n - 1);
    else added.push(l);
  }
  const removed = [...left].flatMap(([l, n]) => Array<string>(n).fill(l));
  if ([...added, ...removed].some((l) => MONEY_WORDS.test(words(l)))) return true;
  const numbers = (text: string) => (text.match(NUMBER) ?? []).join(" ");
  return numbers(before) !== numbers(after);
}

/** More files than this next to a pricing file is no small edit: the owner's hold stays. */
const MAX_FILES = 60;

/**
 * Reads the change `range` (`<base sha>...<sha>`) and says whether it provably changes no price. `files` is the caller's
 * list of changed paths, `hits` those that match a pricing glob. Every doubt is `false`.
 */
export async function provablyNoPriceChange(
  exec: Exec,
  dir: string,
  range: string,
  files: string[],
  hits: string[],
): Promise<boolean> {
  if (files.length > MAX_FILES) return false;
  const raw = await exec(["git", "diff", "--raw", "-z", "--no-renames", "--no-abbrev", range], { cwd: dir });
  if (raw.code !== 0 || !raw.stdout.endsWith("\0")) return false;
  // --raw -z: ":<old mode> <new mode> <old sha> <new sha> <status>\0<path>\0"
  const fields = raw.stdout.split("\0");
  const changes = new Map<string, { status: string; before: string; after: string }>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([AMD])$/.exec(fields[i] as string);
    if (!m) return false;
    const [, oldMode, newMode, before, after, status] = m as unknown as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    // regular files only, and no mode change: a link or a submodule points at content the text does not show
    for (const mode of [oldMode, newMode]) if (!["000000", "100644", "100755"].includes(mode)) return false;
    if (status === "M" && oldMode !== newMode) return false;
    changes.set(fields[i + 1] as string, { status, before, after });
  }
  if (changes.size !== files.length || files.some((f) => !changes.has(f))) return false;

  /** A blob's exact text; null when it is not all there or not plain UTF-8 (the byte count catches both). */
  const blob = async (sha: string): Promise<string | null> => {
    if (/^0+$/.test(sha)) return "";
    const size = await exec(["git", "cat-file", "-s", sha], { cwd: dir });
    const text = await exec(["git", "cat-file", "blob", sha], { cwd: dir });
    if (size.code !== 0 || text.code !== 0 || text.stdout.includes("\0") || text.stdout.includes("\ufffd")) return null;
    return String(Buffer.byteLength(text.stdout)) === size.stdout.trim() ? text.stdout : null;
  };
  for (const [file, c] of changes) {
    if (isTestFile(file)) continue;
    const before = await blob(c.before);
    const after = await blob(c.after);
    if (before === null || after === null) return false;
    if (
      hits.includes(file) ? c.status !== "M" || !harmlessPricingEdit(file, before, after) : mentionsMoney(before, after)
    )
      return false;
  }
  return true;
}
