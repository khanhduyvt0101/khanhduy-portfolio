/**
 * Weekly budget of a feature job's own ideas (`JobConfig.ownIdeasPerWeek`, `docs/standards/autopilot.md` rule 18).
 * Off (0) by default: a feature job then builds real users' requests only. With a budget, a day without a waiting
 * request may start ONE idea of the job's own while fewer than the budget were started this week (Monday to Sunday in
 * `report.timezone`). Requests never count and are never capped.
 *
 * What counts: an idea a session started building (`.autopilot/result.json` `idea`), once per idea id however many
 * runs it takes. A session that ended without a result (time limit, crash) holds one unnamed slot, which the next idea
 * takes over: its retry is not counted twice. State: `<stateDir>/ideas/<product>.json`, written by the runner only
 * (ids and times, no text), so it holds although a failed run's edits of the issue book never land.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./util.ts";

export const MAX_OWN_IDEAS = 20;
/** Runs one idea may take while the week's budget is spent (its start included); then it waits for the next week. */
export const IDEA_RUNS_MAX = 3;
const KEEP_MS = 90 * 86_400_000;
const UNNAMED = "run:";

/** `runs`: the runs that worked on it, oldest first; `open`: its last run failed before the change landed. */
export type Idea = { id: string; at: number; runs: string[]; open: boolean };
export type IdeaBudget = { limit: number; started: Idea[]; left: number; unfinished: Idea | null };

/** The Monday (`YYYY-MM-DD`) of the week `ms` falls in, in the timezone. */
export function weekOf(ms: number, timezone: string): string {
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(ms);
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

const fileOf = (stateDir: string, product: string) => join(stateDir, "ideas", `${product}.json`);

/** Throws on a file that cannot be read: an unknown count must never open the budget again. */
export function readIdeas(stateDir: string, product: string): Idea[] {
  const file = fileOf(stateDir, product);
  if (!existsSync(file)) return [];
  const list = JSON.parse(readFileSync(file, "utf8")) as Idea[];
  if (!Array.isArray(list) || list.some((i) => typeof i?.id !== "string" || !Array.isArray(i.runs)))
    throw new Error(`${file}: not a list of ideas`);
  return list;
}

function write(stateDir: string, product: string, ideas: Idea[], now: number): void {
  mkdirSync(join(stateDir, "ideas"), { recursive: true });
  const kept = ideas.filter((i) => now - i.at < KEEP_MS);
  writeAtomic(fileOf(stateDir, product), `${JSON.stringify(kept, null, 2)}\n`);
}

export function ideaBudget(
  o: { stateDir: string; product: string; limit: number; timezone: string },
  now = Date.now(),
): IdeaBudget {
  if (!o.limit) return { limit: 0, started: [], left: 0, unfinished: null };
  const all = readIdeas(o.stateDir, o.product);
  const week = weekOf(now, o.timezone);
  const started = all.filter((i) => weekOf(i.at, o.timezone) === week);
  const unfinished =
    all.filter((i) => i.open && !i.id.startsWith(UNNAMED) && i.runs.length < IDEA_RUNS_MAX).at(-1) ?? null;
  return { limit: o.limit, started, left: Math.max(0, o.limit - started.length), unfinished };
}

/** The precheck's line that opens a run for an own idea; the runner counts an idea only in a run opened by it. */
export const ownIdeaLine = (b: IdeaBudget): string => `KIT_OWN_IDEA: ${b.started.length}/${b.limit}`;
export const opensOwnIdea = (stdout: string): boolean => /^KIT_OWN_IDEA: \d+\/\d+$/m.test(stdout);

/** What the session named in result.json `idea`: an id of the product's issue book, else null. */
export const ideaId = (v: unknown): string | null =>
  typeof v === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(v.trim()) ? v.trim() : null;

/**
 * Records the end of a run: `own` = the precheck opened it for an own idea and a session ran. `id` null = the session
 * named none: nothing is counted when it ended well (no strong idea is a fine result), one unnamed slot when it did not.
 * A resumed run (`earlier`: the runs it finishes) only updates the idea those runs started.
 */
export function noteIdea(
  o: { stateDir: string; product: string; timezone: string },
  r: { runId: string; earlier?: string[]; own: boolean; id: string | null; failed: boolean },
  now = Date.now(),
): void {
  if (!r.own && !r.earlier?.length) return;
  const all = readIdeas(o.stateDir, o.product);
  let idea = r.earlier?.length ? all.find((i) => i.runs.some((x) => r.earlier?.includes(x))) : undefined;
  if (!idea) {
    if (!r.own || (!r.id && !r.failed)) return;
    const week = weekOf(now, o.timezone);
    const unnamed = all.find((i) => i.id.startsWith(UNNAMED) && weekOf(i.at, o.timezone) === week);
    idea = (r.id ? all.find((i) => i.id === r.id) : undefined) ?? unnamed;
    if (!idea) {
      idea = { id: r.id ?? `${UNNAMED}${r.runId}`, at: now, runs: [], open: false };
      all.push(idea);
    } else if (r.id && idea === unnamed) idea.id = r.id;
  }
  if (!idea.runs.includes(r.runId)) idea.runs.push(r.runId);
  idea.open = r.failed;
  write(o.stateDir, o.product, all, now);
}

/** The run fact a feature session reads; "" for a job without a budget. */
export function ideaPrompt(limit: number, b: IdeaBudget | null): string {
  if (!limit) return "";
  if (!b)
    return "- own ideas: none in this run (a direct request waits, or this week's budget is spent): requests only";
  const ids = b.started.map((i) => i.id).join(", ");
  return [
    `- own ideas: ${b.started.length} of ${b.limit} started this week${ids ? ` (${ids})` : ""}. No direct request waited at the start, so this run may build ${b.left ? "ONE idea of your own, the most useful one; none when nothing is strong enough (a fine result)" : "no new idea, only the unfinished one below"}.`,
    '  Building one: name its issue-book id in `.autopilot/result.json` `idea` (e.g. `"idea": "F-12"`), also when it is unfinished; a user\'s request is never an `idea`.',
    b.unfinished
      ? `  unfinished: ${b.unfinished.id} (its last run failed): finish it first; it does not count again.`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}
