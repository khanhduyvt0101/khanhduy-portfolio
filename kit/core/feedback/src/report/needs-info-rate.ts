/**
 * How often a real user's report needed a round trip (`needs_info`) in the last N days, and which facts were asked
 * for: the measure of standard `support.md` rule 16 (target under 5%). Zero tokens, read-only.
 *
 *   bun kit/core/feedback/src/report/needs-info-rate.ts [--days 30] [--app <id>] [--json]
 *
 * Reads the admin API (`FEEDBACKCTL_URL` + `FEEDBACKCTL_TOKEN`), else the host's `feedbackctl`. Counted: reports
 * not flagged internal and not closed as our own test (`auto-triage`). A report counts once however often it went
 * to `needs_info`; the guard's moves (a person reads it) and "answered, waiting" after a reply are not info asks.
 * Each counted ask is grouped by its note's `missing: <field>`; an ask without one is `unnamed` (a rule break).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCaptureField } from "./completeness.ts";

export interface RateReport {
  id: string;
  app_id?: string;
  internal?: boolean | number;
  created_at?: number;
  events?: { kind?: string; to_status?: string | null; body?: string | null; actor?: string | null }[];
}

export interface Rate {
  days: number;
  reports: number;
  needsInfo: number;
  /** percent, one decimal */
  rate: number;
  byField: Record<string, number>;
  ids: string[];
}

// the runner's old automatic status after a reply ("answered", never an ask; the runner sets none since rule 16)
const NOT_AN_ASK = /^(guard:|answered by the support job|missing: the user's answer to the support job's reply)/i;

/** The field a needs_info note names (as the runner checks it): a capture field or a snake_case fact, else unnamed. */
export function askedField(note: string): string {
  const f = /^missing: ([a-z][a-z0-9]{0,19}(?:_[a-z0-9]{1,19}){0,3})(?![a-z0-9_])/.exec(note.trim())?.[1];
  return f && (f.includes("_") || isCaptureField(f)) ? f : "unnamed";
}

/** The rate over already loaded reports (with their events). */
export function needsInfoRate(reports: RateReport[], days: number): Rate {
  const counted = reports.filter(
    (r) => !r.internal && !(r.events ?? []).some((e) => /^auto-triage\b/i.test(e.body ?? "")),
  );
  const byField: Record<string, number> = {};
  const ids: string[] = [];
  for (const r of counted) {
    const asks = (r.events ?? []).filter((e) => e.to_status === "needs_info" && !NOT_AN_ASK.test(e.body ?? ""));
    if (!asks.length) continue;
    ids.push(r.id);
    const field = askedField(asks[0]?.body ?? "");
    byField[field] = (byField[field] ?? 0) + 1;
  }
  const rate = counted.length ? Math.round((1000 * ids.length) / counted.length) / 10 : 0;
  return { days, reports: counted.length, needsInfo: ids.length, rate, byField, ids };
}

type Fetch = (path: string) => Promise<Record<string, unknown>>;

function source(env: Record<string, string | undefined>): Fetch {
  const base = env.FEEDBACKCTL_URL?.trim().replace(/\/+$/, "");
  const token = env.FEEDBACKCTL_TOKEN?.trim();
  if (base && token)
    return async (path) => {
      const res = await fetch(`${base}${path}`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`feedback service answered ${res.status}`);
      return (await res.json()) as Record<string, unknown>;
    };
  // feedbackctl through a file: a large answer on a pipe can be cut when the process exits
  const dir = mkdtempSync(join(tmpdir(), "needs-info-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  return async (path) => {
    const url = new URL(path, "http://x");
    const args = url.pathname.endsWith("/feedback")
      ? [
          "list",
          "--since",
          String(url.searchParams.get("since")),
          "--limit",
          "50",
          ...(url.searchParams.get("cursor") ? ["--cursor", String(url.searchParams.get("cursor"))] : []),
          ...(url.searchParams.get("app") ? ["--app", String(url.searchParams.get("app"))] : []),
        ]
      : ["show", url.pathname.split("/").pop() as string, "--no-download"];
    const out = join(dir, "out.json");
    const run = spawnSync("sh", ["-c", 'feedbackctl "$@" --json > "$OUT"', "sh", ...args], {
      env: { ...process.env, OUT: out },
    });
    if (run.status !== 0) throw new Error(`feedbackctl ${args[0]} exited ${run.status}`);
    return JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
  };
}

/** Lists the window's reports and reads each one's events. */
export async function measure(env: Record<string, string | undefined>, days: number, app?: string): Promise<Rate> {
  const get = source(env);
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const listed: RateReport[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 100; page++) {
    const query = new URLSearchParams({ since, limit: "50", ...(cursor ? { cursor } : {}), ...(app ? { app } : {}) });
    const body = await get(`/admin/v1/feedback?${query}`);
    const reports = Array.isArray(body.reports) ? (body.reports as RateReport[]) : [];
    listed.push(...reports);
    cursor = typeof body.next_cursor === "string" ? body.next_cursor : null;
    if (!cursor || !reports.length) break;
  }
  const full: RateReport[] = [];
  for (const r of listed.filter((x) => !x.internal)) {
    const body = await get(`/admin/v1/feedback/${encodeURIComponent(r.id)}`);
    full.push(((body.report ?? body) as RateReport) ?? r);
  }
  return needsInfoRate(full, days);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const opt = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const days = Number(opt("--days") ?? 30);
  try {
    const r = await measure(process.env, Number.isFinite(days) && days > 0 ? days : 30, opt("--app"));
    if (argv.includes("--json")) console.log(JSON.stringify(r));
    else {
      const fields = Object.entries(r.byField)
        .sort((a, b) => b[1] - a[1])
        .map(([f, n]) => `${f} ${n}`)
        .join(", ");
      console.log(
        `needs_info ${r.needsInfo}/${r.reports} real reports in ${r.days} days = ${r.rate}% (target < 5%)${fields ? `; asked for: ${fields}` : ""}`,
      );
    }
  } catch (e) {
    console.error(`needs-info-rate: ${e instanceof Error ? e.message : e}`);
    process.exit(2);
  }
}
