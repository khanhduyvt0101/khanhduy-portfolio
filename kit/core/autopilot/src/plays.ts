import { existsSync, readFileSync } from "node:fs";
import { hostSetting } from "./keywords.ts";

/**
 * Growth plays (`skills/kit-growth/references/plays.md`): one strict line per play in `docs/market.md` section
 * `## Plays`, shared by the growth job (writes them) and the product's posting job (reads `queued` and `held` lines):
 *
 *   - <YYYY-MM-DD> <type> | <target> | <channel>[, <channel>] | <status>
 *
 * The posting job reports what it did per play in a status file (`KIT_PLAYS_STATUS` in the environment or the host
 * file `/etc/kit/host.env`, `{product}` replaced) that the
 * growth briefing reads, so the next review copies each status into its line and never queues a play again.
 */
export const PLAY_TYPES = [
  "crawlers",
  "competitor-page",
  "free-tool",
  "thread-reply",
  "repost",
  "press-release",
] as const;
export type PlayType = (typeof PLAY_TYPES)[number];
/** Played by the owner-enabled posting job; the others are done by the follow-up, blog or feature job. */
export const DISTRIBUTION_TYPES: readonly PlayType[] = ["thread-reply", "repost", "press-release"];
/** `queued`: the posting job should act. `held`: it tried and waits (re-checked). The rest are final. */
export const PLAY_STATES = ["queued", "held", "scheduled", "posted", "skipped"] as const;
export type PlayState = (typeof PLAY_STATES)[number];

export interface Play {
  date: string;
  type: PlayType;
  target: string;
  channels: string[];
  state: PlayState;
  /** posted: the live URL. */
  url?: string;
  /** scheduled / posted: the day. */
  on?: string;
  /** held / skipped: why. */
  why?: string;
}

const DAY = /^20\d\d-\d\d-\d\d$/;
const URL_RE = /^https?:\/\/\S+$/;
const CHANNEL = /^[a-z0-9][a-z0-9.-]*$/;

/** Status part alone (`queued`, `held <why>`, `scheduled <day>`, `posted <url> <day>`, `skipped <why>`). */
export function parsePlayStatus(text: string): Pick<Play, "state" | "url" | "on" | "why"> | string {
  const [word = "", ...rest] = text.trim().split(/\s+/);
  const tail = rest.join(" ");
  switch (word) {
    case "queued":
      return rest.length ? "status `queued` takes nothing after it" : { state: "queued" };
    case "held":
    case "skipped":
      return tail ? { state: word, why: tail } : `status \`${word}\` needs a reason`;
    case "scheduled":
      return rest.length === 1 && DAY.test(tail) ? { state: "scheduled", on: tail } : "use `scheduled <YYYY-MM-DD>`";
    case "posted": {
      const [url = "", on = ""] = rest;
      return rest.length === 2 && URL_RE.test(url) && DAY.test(on)
        ? { state: "posted", url, on }
        : "use `posted <url> <YYYY-MM-DD>`";
    }
    default:
      return `unknown status \`${word}\` (${PLAY_STATES.join(", ")})`;
  }
}

/** One play line (with or without the leading `- `) -> the play, or why it breaks the format. */
export function parsePlayLine(line: string): { play: Play } | { error: string } {
  const body = line.trim().replace(/^[-*]\s+/, "");
  const parts = body.split("|").map((p) => p.trim());
  if (parts.length !== 4) return { error: "needs 4 fields: `<date> <type> | <target> | <channel> | <status>`" };
  const [head = "", target = "", channelText = "", statusText = ""] = parts;
  const [date = "", type = "", ...extra] = head.split(/\s+/);
  if (!DAY.test(date)) return { error: "starts with the date YYYY-MM-DD" };
  if (extra.length || !(PLAY_TYPES as readonly string[]).includes(type))
    return { error: `type is one of ${PLAY_TYPES.join(", ")}` };
  if (!target) return { error: "target is empty" };
  if ((type === "thread-reply" || type === "repost") && !URL_RE.test(target))
    return { error: `${type} target is the thread or article URL` };
  const channels = channelText.split(",").map((c) => c.trim());
  if (!channels.length || channels.some((c) => !CHANNEL.test(c)))
    return { error: "channel: lowercase ids, comma-separated (e.g. `reddit`, `devto`, `free`, `blog`)" };
  const status = parsePlayStatus(statusText);
  if (typeof status === "string") return { error: status };
  return { play: { date, type: type as PlayType, target, channels, ...status } };
}

/** Bullet lines of the `## Plays` section of a markdown file. */
export function playsSection(md: string): string[] {
  const out: string[] = [];
  let on = false;
  for (const line of md.split("\n")) {
    if (/^##\s/.test(line)) {
      on = /^##\s+plays\s*$/i.test(line);
      continue;
    }
    if (on && /^\s*[-*]\s+/.test(line)) out.push(line.trim());
  }
  return out;
}

/** Every play of a market.md plus the lines that break the format (the growth job fixes them). */
export function readPlays(md: string): { plays: Play[]; invalid: { line: string; error: string }[] } {
  const plays: Play[] = [];
  const invalid: { line: string; error: string }[] = [];
  for (const line of playsSection(md)) {
    const r = parsePlayLine(line);
    if ("play" in r) plays.push(r.play);
    else invalid.push({ line, error: r.error });
  }
  return { plays, invalid };
}

/** The status file the posting job writes (path in `KIT_PLAYS_STATUS`, `{product}` replaced). */
export interface PlaysStatusFile {
  updated?: string;
  plays?: { type?: string; target?: string; channel?: string; status?: string }[];
  invalid?: { line?: string; error?: string }[];
}

/**
 * Growth briefing part: one line per play the posting job handled (`<type> <target> <channel>: <status>`), the
 * status in the line format, plus the lines it could not read. Throws when nothing is configured or written yet.
 */
export function playsStatusBrief(
  product: string,
  pathTemplate = hostSetting("KIT_PLAYS_STATUS"),
  max = 40,
): { updated?: string; plays: string[]; invalid: string[]; more?: number } {
  if (!pathTemplate) throw new Error("KIT_PLAYS_STATUS is not set: the host runs no posting job for plays");
  const file = pathTemplate.replaceAll("{product}", product);
  if (!existsSync(file)) throw new Error(`no plays status yet (${file})`);
  const data = JSON.parse(readFileSync(file, "utf8")) as PlaysStatusFile;
  const lines: string[] = [];
  for (const p of data.plays ?? []) {
    if (!p.type || !p.target || !p.status) continue;
    const ok = typeof parsePlayStatus(p.status) !== "string";
    lines.push(`${p.type} ${p.target} ${p.channel ?? "-"}: ${ok ? p.status : `held unreadable status (${p.status})`}`);
  }
  const invalid = (data.invalid ?? []).map((i) => `${i.line ?? ""} -> ${i.error ?? "unreadable"}`).slice(0, 10);
  return {
    ...(data.updated ? { updated: data.updated } : {}),
    plays: lines.slice(0, max),
    invalid,
    ...(lines.length > max ? { more: lines.length - max } : {}),
  };
}
