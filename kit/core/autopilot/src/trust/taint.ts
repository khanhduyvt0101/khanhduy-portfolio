// Decision layer, part 2: taint lineage on artefacts (standard `security.md`). Whatever a run derives from its inputs
// (issues, learned answers, asks, PRs, summaries) carries the run's trust and where it came from. Reading it back can
// only LOWER trust: the result is the lowest of the store's own default and every taint mark found, so an outsider
// who writes `Kit-Taint: operator` into a chat gains nothing.

import { lowest, parseTrust, type Trust } from "./table.ts";

export interface Taint {
  v: 1;
  trust: Trust;
  /** where it came from, oldest first: `<channel>:<id>` or `run:<run id>` (at most `SRC_MAX`) */
  src: string[];
}

export const SRC_MAX = 10;
const SRC = /^[a-z][a-z0-9-]{0,30}:[A-Za-z0-9._/@-]{1,120}$/;

/** A taint value: the lowest of the given levels, the sources joined (deduped, oldest first, bounded). */
export function taint(trust: Trust | Trust[], ...src: (string | string[] | undefined | null)[]): Taint {
  const all = src.flat().filter((s): s is string => typeof s === "string" && SRC.test(s));
  return { v: 1, trust: lowest(...[trust].flat()), src: [...new Set(all)].slice(0, SRC_MAX) };
}

/** Merge several taints (a derived artefact of several inputs): lowest trust, sources joined. */
export function joinTaint(...ts: (Taint | null | undefined)[]): Taint {
  const xs = ts.filter((t): t is Taint => !!t);
  return taint(
    xs.length ? xs.map((t) => t.trust) : ["untrusted"],
    xs.flatMap((t) => t.src),
  );
}

/** The trailer line of a text artefact (issue/report body, PR body, commit message, ask). */
export function taintTrailer(t: Taint): string {
  return `Kit-Taint: ${t.trust}${t.src.length ? ` src=${t.src.join(",")}` : ""}`;
}

/** A text with its trailer appended (once; an existing trailer of the same text is kept, the lower one wins on read). */
export function withTrailer(text: string, t: Taint): string {
  const line = taintTrailer(t);
  return text.includes(line) ? text : `${text.replace(/\s+$/, "")}\n\n${line}\n`;
}

const TRAILER = /^[ \t>*-]*Kit-Taint:[ \t]*([A-Za-z]+)(?:[ \t]+src=([^\s]*))?/gm;

/**
 * The taint of a text artefact read from a store whose own default is `storeDefault` (e.g. a Watch issue or a
 * feedback report: `untrusted`). Every trailer found can only lower it; an unreadable level counts as untrusted.
 */
export function readTextTaint(text: string, storeDefault: Trust): Taint {
  const levels: unknown[] = [storeDefault];
  const src: string[] = [];
  for (const m of text.matchAll(TRAILER)) {
    levels.push(parseTrust(m[1]?.toLowerCase()) ?? "untrusted");
    for (const s of (m[2] ?? "").split(",")) if (s) src.push(s);
  }
  return taint(lowest(...levels), src);
}

/** The taint of a JSON artefact (`taint` field), lowered to the store's default; missing/garbled = the default. */
export function readJsonTaint(obj: unknown, storeDefault: Trust): Taint {
  const t = obj && typeof obj === "object" ? (obj as { taint?: unknown }).taint : undefined;
  if (!t || typeof t !== "object") return taint(storeDefault);
  const { trust, src } = t as { trust?: unknown; src?: unknown };
  return taint(
    lowest(storeDefault, parseTrust(trust) ?? "untrusted"),
    Array.isArray(src) ? src.filter((s): s is string => typeof s === "string") : [],
  );
}
