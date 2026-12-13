import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Words the runner looks for in agent-written run texts (`action`, leftovers), English built in. Agents write in the
 * owner's language (`report.language`), so `kit/core/autopilot/locales/<language>.json` adds that language's words
 * under the same keys; every locale file present is read, and a kit without any works in English only.
 */
export type WordKey = "housekeeping" | "housekeepingObject" | "release";

const ENGLISH: Record<WordKey, string> = {
  housekeeping: "close|stop|end|kill|remove|delete|clean",
  housekeepingObject: "tabs?|windows?|sessions?|locks?|temp|tmp|scratch|screenshots?|browsers?",
  release: "release|releases|released|deploy|deployment|ship|submit|publish|handoff|hand-off|rollout|upload",
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function localeWords(dir: string): Record<WordKey, string[]> {
  const out: Record<WordKey, string[]> = { housekeeping: [], housekeepingObject: [], release: [] };
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return out;
  }
  for (const file of files.sort()) {
    const data = JSON.parse(readFileSync(join(dir, file), "utf8")) as Partial<Record<WordKey, unknown>>;
    for (const key of Object.keys(out) as WordKey[]) {
      const list = data[key];
      if (Array.isArray(list)) out[key].push(...list.filter((w): w is string => typeof w === "string" && !!w.trim()));
    }
  }
  return out;
}

/** One case-insensitive matcher per key: English as whole words, locale phrases as given. */
export function wordMatchers(dir = join(import.meta.dir, "..", "locales")): Record<WordKey, RegExp> {
  const extra = localeWords(dir);
  const build = (key: WordKey) => {
    const more = extra[key].map((w) => escapeRe(w.trim().toLowerCase()));
    return new RegExp(`\\b(${ENGLISH[key]})\\b${more.length ? `|${more.join("|")}` : ""}`, "i");
  };
  return {
    housekeeping: build("housekeeping"),
    housekeepingObject: build("housekeepingObject"),
    release: build("release"),
  };
}

export const WORDS = wordMatchers();
