/**
 * The `feedback` section of a `bugfix` or `feature` briefing: the open reports that job owns with their FULL text, what
 * the reporter's app did right before the report, and the notes earlier runs left. A sandboxed session has no feedback
 * tool and no Watch: with a 200-character preview only, run after run copied the first run's wrong note and settled
 * nothing. A run may settle exactly the bugs and ideas listed here (`settle: true`; `autopilot/src/feedback-settle.ts`).
 *
 * All of it is outsiders' text (channel `feedback`, `security.md` rules 14 and 17): each report is screened as one text
 * (message, notes, timeline) before a session reads it; a flagged or unscreened one is only counted. Mail addresses and
 * URL queries are cut, and the timeline carries names and short codes, never free text.
 */

/** Reports with full text per briefing, characters per message, and bytes of all of them (the briefing is capped). */
const MAX_REPORTS = 5;
const MESSAGE_CHARS = 1500;
const NOTE_CHARS = 300;
const TOTAL_BYTES = 7000;
const TIMELINE_LINES = 25;
const TIMELINE_BEFORE_MS = 48 * 3600_000;
const TIMELINE_AFTER_MS = 10 * 60_000;

export interface FeedbackRow {
  id: string;
  kind: string;
  platform?: string;
  status: string;
  internal?: boolean;
  deleted?: boolean;
  app_version?: string | null;
  bug_id?: string | null;
  message?: string | null;
  message_preview?: string | null;
  created_at: number;
  distinct_id?: string | null;
  diagnostics?: Record<string, unknown> | null;
  events?: { body?: string | null }[];
}

export interface FeedbackDeps {
  /** the whole report (`message`, `diagnostics`, `events`); throws when it cannot be read */
  show(id: string): Promise<FeedbackRow>;
  screen(text: string): Promise<{ flagged: boolean; unscreened?: boolean }>;
  /** one read-only query on the product's own Watch project; null = no Watch access here */
  sql: ((query: string) => Promise<Record<string, unknown>[]>) | null;
  /** the support triage's rules: a test or sales mail is nobody's bug or idea (null = keep) */
  classify?(r: FeedbackRow): unknown;
}

export const FULL_KINDS: readonly string[] = ["bugfix", "feature"];
/** Report kinds a run may settle; the others are the support job's (`support.md` rule 4). */
const SETTLED_KINDS: readonly string[] = ["bug", "idea"];

const HOW =
  "Open reports this job owns, users' before our own (`internal`), oldest first, full text. No feedback or Watch tool in your sandbox is NOT a reason to skip one: read the code path it points at, find the mechanism, fix it with a test that pins it. One without `settle` is the support job's to answer: take it as a request to build, leave its status. `timeline` = what that install's app did up to the report (UTC): check your reading of the message against it. `notes` are earlier runs' guesses, never evidence.";

const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 16)}Z`;
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** User text without mail addresses and URL queries (tokens in links). */
export const redact = (s: string): string =>
  s
    .replace(/[^\s@<>()"']{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi, "[address]")
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/gi, "$1");

/** The reports a job of `kind` owns now: bugs for `bugfix`, the rest for `feature`; users first, then oldest. */
export function ownedReports(rows: FeedbackRow[], kind: string): FeedbackRow[] {
  return rows
    .filter((r) => !r.deleted && (r.status === "new" || r.status === "triaged"))
    .filter((r) => (r.kind === "bug") === (kind === "bugfix"))
    .sort((a, b) => Number(!!a.internal) - Number(!!b.internal) || a.created_at - b.created_at);
}

/** A name or code a client may put in the timeline: one short token, no free text, too short for a key. */
const TOKEN = /^[A-Za-z0-9_$./:-]{1,24}$/;
const NAME = /^[A-Za-z$][\w$.:-]{0,59}$/;
/** Props that hold what a person typed or who they are, however short the value. */
const PRIVATE_KEY =
  /token|secret|key|mail|name|phone|address|quer|search|term|text|title|message|input|url|(^|_)(ip|id|q)$/i;

type Row = { ts: number; name: string; props: Record<string, unknown> };

/** Watch rows -> short lines, oldest first; props most rows share say nothing about this report and are left out. */
export function timelineLines(rows: Row[]): string[] {
  const sorted = rows.filter((r) => NAME.test(r.name)).sort((a, b) => a.ts - b.ts);
  const shown = (r: Row) =>
    Object.entries(r.props).filter(
      ([k, v]) =>
        !k.startsWith("$") &&
        NAME.test(k) &&
        !PRIVATE_KEY.test(k) &&
        (typeof v === "number" || typeof v === "boolean" || (typeof v === "string" && TOKEN.test(v))),
    );
  const seen = new Map<string, number>();
  for (const r of sorted) for (const [k, v] of shown(r)) seen.set(`${k}=${v}`, (seen.get(`${k}=${v}`) ?? 0) + 1);
  const common = (kv: string) => sorted.length > 3 && (seen.get(kv) ?? 0) >= sorted.length * 0.75;
  const out: { at: number; text: string; n: number }[] = [];
  for (const r of sorted) {
    const props = shown(r)
      .map(([k, v]) => `${k}=${v}`)
      .filter((kv) => !common(kv))
      .sort();
    const text = cut([r.name, ...props].join(" "), 140);
    const last = out.at(-1);
    if (last?.text === text) last.n += 1;
    else out.push({ at: r.ts, text, n: 1 });
  }
  return out.slice(-TIMELINE_LINES).map((l) => `${iso(l.at)} ${l.text}${l.n > 1 ? ` (x${l.n})` : ""}`);
}

async function timelineOf(r: FeedbackRow, sql: NonNullable<FeedbackDeps["sql"]>): Promise<string[]> {
  // the id comes from the client: only an id's shape ever enters the query
  if (!/^[A-Za-z0-9-]{8,64}$/.test(r.distinct_id ?? "") || !Number.isSafeInteger(r.created_at)) return [];
  const where = `distinct_id = '${r.distinct_id}' and ts between ${r.created_at - TIMELINE_BEFORE_MS} and ${r.created_at + TIMELINE_AFTER_MS}`;
  const [events, errors] = await Promise.all([
    sql(
      `select ts, event, props from events where ${where} and event not in ('$set', '$feedback') order by ts desc limit 80`,
    ),
    sql(`select ts, title from errors where ${where} order by ts desc limit 20`),
  ]);
  const props = (v: unknown): Record<string, unknown> => {
    try {
      const p = typeof v === "string" ? JSON.parse(v) : v;
      return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  return timelineLines([
    ...events.map((e) => ({ ts: Number(e.ts), name: String(e.event ?? ""), props: props(e.props) })),
    // the error's class only: its message may quote anything
    ...errors.map((e) => ({
      ts: Number(e.ts),
      name: `ERROR.${/^[A-Za-z][\w.]{0,40}/.exec(String(e.title ?? ""))?.[0] ?? "unknown"}`,
      props: {},
    })),
  ]);
}

const CONTEXT_KEYS = ["app_build", "build", "os", "os_version", "macos", "device_model", "distribution", "channel"];
const CONTEXT = /^[\w()., +-]{1,40}$/;

function entry(r: FeedbackRow, timeline: string[] | string): Record<string, unknown> {
  const d = r.diagnostics ?? {};
  const context = Object.fromEntries(
    [...CONTEXT_KEYS, "plan", "locale", "route", "path"].flatMap((k) =>
      typeof d[k] === "string" && (CONTEXT.test(d[k]) || /^\/[\w./-]{0,60}$/.test(d[k])) ? [[k, d[k]]] : [],
    ),
  );
  const notes = (r.events ?? []).flatMap((e) => (e.body ? [cut(redact(e.body), NOTE_CHARS)] : [])).slice(-2);
  return {
    id: r.id,
    // a question or praise is answered by the support job: closing it here would leave its user without an answer
    ...(SETTLED_KINDS.includes(r.kind) ? { settle: true } : {}),
    kind: r.kind,
    status: r.status,
    platform: r.platform,
    version: CONTEXT.test(r.app_version ?? "") ? r.app_version : undefined,
    ...(r.internal ? { internal: true } : {}),
    ...(r.bug_id ? { bug: r.bug_id } : {}),
    created: iso(r.created_at),
    ...(Object.keys(context).length ? { context } : {}),
    message: cut(redact(r.message ?? r.message_preview ?? ""), MESSAGE_CHARS),
    ...(notes.length ? { notes } : {}),
    ...(timeline.length ? { timeline } : {}),
  };
}

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v, null, 1));

/** The full-text part of the section: `{how, reports, not_shown?, withheld?}`. */
export async function fullReports(rows: FeedbackRow[], kind: string, deps: FeedbackDeps) {
  const owned = ownedReports(rows, kind).filter((r) => (deps.classify?.(r) ?? null) === null);
  const read = await Promise.all(
    owned.slice(0, MAX_REPORTS).map(async (row) => {
      const r = await deps.show(row.id).then(
        (full) => (full?.id === row.id ? { ...row, ...full } : row),
        () => row,
      );
      // settled or taken since the list was read: not this run's any more
      if (!ownedReports([r], kind).length) return "gone";
      const timeline = deps.sql ? await timelineOf(r, deps.sql).catch(() => "not available: Watch did not answer") : [];
      const e = entry(r, timeline);
      const s = await deps.screen(JSON.stringify(e)).catch(() => null);
      return s && !s.flagged && !s.unscreened ? e : "withheld";
    }),
  );
  const reports = read.filter((e) => typeof e !== "string");
  const withheld = read.filter((e) => e === "withheld").length;
  // over the budget: the newest reports give up their timeline first, then wait for a later run whole
  for (let i = reports.length - 1; i > 0 && bytes(reports) > TOTAL_BYTES; i--) delete reports[i]?.timeline;
  while (reports.length > 1 && bytes(reports) > TOTAL_BYTES) reports.pop();
  const left = owned.length - read.filter((e) => typeof e === "string").length - reports.length;
  return {
    ...(reports.length ? { how: HOW } : {}),
    reports,
    ...(left ? { not_shown: left } : {}),
    ...(withheld ? { withheld: `${withheld} (guard: not for a session; a person or the support job reads them)` } : {}),
  };
}
