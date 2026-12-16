import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RunRecord } from "./types.ts";
import { writeAtomic } from "./util.ts";

/**
 * Run history: one row per `run_id`, written only by the runner. Every write is an upsert, so replaying a write
 * changes nothing. Deliveries to other systems go through `outbox`; messages to the owner through `reports`.
 */
const SCHEMA = `
create table if not exists runs (
  run_id text primary key, product text not null, job text not null, kind text not null, host text not null,
  model text, status text not null, outcome text not null default '', detail text not null default '',
  started_at integer not null, ended_at integer, timeout_s integer not null,
  sessions integer not null default 0, turns integer not null default 0,
  input_tokens integer not null default 0, output_tokens integer not null default 0,
  cache_read_tokens integer not null default 0, cache_write_tokens integer not null default 0,
  cost_usd real not null default 0, pr_url text, issues text not null default '[]',
  phases text not null default '{}', summary text not null default '', action text not null default '',
  handoff text not null default '',
  trust text not null default ''
);
create index if not exists runs_started on runs (started_at);
create table if not exists outbox (
  id text primary key, target text not null, payload text not null, created_at integer not null,
  attempts integer not null default 0, next_at integer not null default 0, delivered_at integer, last_error text
);
create table if not exists reports (
  id text primary key, product text not null, job text not null, key text not null, severity text not null,
  text text not null, created_at integer not null, sent_at integer, repeats integer not null default 0
);`;

const COLS = [
  "run_id",
  "product",
  "job",
  "kind",
  "host",
  "model",
  "status",
  "outcome",
  "detail",
  "started_at",
  "ended_at",
  "timeout_s",
  "sessions",
  "turns",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "cost_usd",
  "pr_url",
  "issues",
  "phases",
  "summary",
  "action",
  "handoff",
  "trust",
] as const;

type Row = Omit<RunRecord, "issues" | "phases" | "handoff" | "trust" | "followup"> & {
  issues: string;
  phases: string;
  handoff: string;
  trust: string;
};
export interface OutboxRow {
  id: string;
  target: string;
  payload: string;
  /** Place in line: the insertion order (rowid), never the wall clock (a VM clock step reordered an issue's rows). */
  seq: number;
}
export interface ReportRow {
  id: string;
  product: string;
  job: string;
  /** Dedupe key: product, job and outcome. Never the text, which differs by an id or a time. */
  key: string;
  severity: string;
  text: string;
  created_at: number;
  sent_at: number | null;
  repeats: number;
}

/** Outbox rows whose run (the id up to the first `:`) belongs to the product bound as the next parameter. */
const OF_PRODUCT = "substr(id, 1, instr(id, ':') - 1) in (select run_id from runs where product = ?)";

/** How long a ledger statement waits for another runner's lock before failing. */
export const LEDGER_BUSY_MS = 30_000;

export class Ledger {
  readonly db: Database;

  constructor(readonly path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    // busy_timeout FIRST: `journal_mode = wal` and the schema need a lock, and without a busy handler SQLite fails at
    // once with "database is locked" when another runner writes. Two units starting in the same second (one
    // product's bugfix + bugfix-urgent) killed the scheduled run before its monitor check-in (the check-in was
    // missed). 30 s: runs on a busy host (load 20) hold write transactions longer than 5 s.
    this.db.exec(`pragma busy_timeout = ${LEDGER_BUSY_MS};`);
    this.db.exec("pragma journal_mode = wal;");
    this.db.exec(SCHEMA);
    // `handoff` came later (self-handling): add it to a ledger made by an older runner. Older runners on the same
    // machine name their columns, so the extra column with a default does not bother them.
    // `trust` came with the decision layer (standard `security.md`) the same way.
    const cols = this.db.query<{ name: string }, []>("pragma table_info(runs)").all();
    for (const col of ["handoff", "trust"])
      if (!cols.some((c) => c.name === col)) {
        try {
          this.db.exec(`alter table runs add column ${col} text not null default ''`);
        } catch (e) {
          if (!/duplicate column/i.test(String(e))) throw e;
        }
      }
  }

  static open(stateDir: string): Ledger {
    return new Ledger(join(stateDir, "ledger.db"));
  }

  /** Insert or update by `run_id`. A finished run is never reopened. */
  upsertRun(r: RunRecord): void {
    const { followup: _f, ...rest } = r;
    const row: Row = {
      ...rest,
      issues: JSON.stringify(r.issues),
      phases: JSON.stringify(r.phases),
      handoff: r.handoff ?? "",
      trust: r.trust ?? "",
    };
    const set = COLS.filter((c) => c !== "run_id" && c !== "started_at")
      .map((c) => `${c} = excluded.${c}`)
      .join(", ");
    this.db
      .query(
        `insert into runs (${COLS.join(", ")}) values (${COLS.map((c) => `$${c}`).join(", ")})
         on conflict (run_id) do update set ${set}
         where runs.status = 'running' or excluded.status != 'running'`,
      )
      .run(Object.fromEntries(COLS.map((c) => [`$${c}`, row[c]])) as Record<string, string | number | null>);
  }

  getRun(runId: string): RunRecord | null {
    const row = this.db.query("select * from runs where run_id = ?").get(runId) as Row | null;
    return row ? toRecord(row) : null;
  }

  /**
   * Earlier runs of `job` that carried pull request `prUrl`, newest first. A resume carries the PR of the run it
   * resumes but pushes to that run's branch (`ap/<job>/<run_id>`), so a failed resume has no branch of its own.
   */
  prRuns(product: string, job: string, prUrl: string, beforeMs: number): string[] {
    const rows = this.db
      .query(
        "select run_id from runs where product = ? and job = ? and pr_url = ? and started_at <= ? and run_id not like '%.%' order by started_at desc, run_id desc",
      )
      .all(product, job, prUrl, beforeMs) as { run_id: string }[];
    return rows.map((r) => r.run_id);
  }

  /** Runs started since `sinceMs`, newest first; `product` limits to one product. */
  listRuns(sinceMs = 0, limit = 500, product: string | null = null): RunRecord[] {
    const rows = this.db.query(
      "select * from runs where started_at >= ? and (? is null or product = ?) order by started_at desc limit ?",
    );
    return (rows.all(sinceMs, product, product, limit) as Row[]).map(toRecord);
  }

  /** Cost of a product's runs started since `sinceMs` (the daily budget). */
  spentSince(product: string, sinceMs: number): number {
    const row = this.db
      .query("select coalesce(sum(cost_usd), 0) usd from runs where product = ? and started_at >= ?")
      .get(product, sinceMs) as { usd: number };
    return row.usd;
  }

  /** A run still going (its worktree and branch must be left alone). */
  isRunning(runId: string): boolean {
    return this.db.query("select 1 from runs where run_id = ? and status = 'running'").get(runId) !== null;
  }

  runningJobs(product: string): string[] {
    return this.db
      .query<{ job: string }, [string]>("select distinct job from runs where product = ? and status = 'running'")
      .all(product)
      .map((r) => r.job);
  }

  running(product: string, job: string): RunRecord[] {
    return (
      this.db
        .query("select * from runs where product = ? and job = ? and status = 'running'")
        .all(product, job) as Row[]
    ).map(toRecord);
  }

  /**
   * The job's newest finished run started before `before` that counts as a run: not skipped, not a `decision` row,
   * not a row the follow-up job wrote for another run (`<run_id>.closed` / `.unsettled`).
   */
  previousRun(product: string, job: string, before: number): RunRecord | null {
    const row = this.db
      .query(
        `select * from runs where product = ? and job = ? and started_at < ? and status not in ('skipped', 'running')
           and kind != 'decision' and instr(run_id, '.') = 0 order by started_at desc limit 1`,
      )
      .get(product, job, before) as Row | null;
    return row ? toRecord(row) : null;
  }

  /** The job's failed runs ending `outcome` started since `sinceMs` that no `<run_id>.closed` row settles yet, oldest first. */
  unsettledFailures(product: string, job: string, outcome: string, sinceMs: number): RunRecord[] {
    return (
      this.db
        .query(
          `select * from runs r where product = ? and job = ? and status = 'failed' and outcome = ? and started_at >= ?
             and not exists (select 1 from runs c where c.run_id = r.run_id || '.closed') order by started_at`,
        )
        .all(product, job, outcome, sinceMs) as Row[]
    ).map(toRecord);
  }

  discardStart(runId: string): void {
    this.db.query("delete from runs where run_id = ? and status = 'running'").run(runId);
  }

  /** Queue a delivery. The id is the idempotency key: queuing the same event twice keeps one row. */
  enqueue(id: string, target: string, payload: unknown, now = Date.now()): void {
    this.db
      .query("insert into outbox (id, target, payload, created_at) values (?, ?, ?, ?) on conflict (id) do nothing")
      .run(id, target, JSON.stringify(payload), now);
  }

  /**
   * Due rows, in the order they were queued. With `product`: only rows of that product's runs (row ids start with the run id).
   * Products on one machine share the state dir, and a row must leave with its own product's credentials: another
   * product's cashbook client or watch key would be refused or land the event in the wrong watch project.
   */
  pending(now = Date.now(), limit = 200, product?: string): OutboxRow[] {
    if (product === undefined)
      return this.db
        .query("select rowid seq, * from outbox where delivered_at is null and next_at <= ? order by rowid limit ?")
        .all(now, limit) as OutboxRow[];
    return this.db
      .query(`select rowid seq, * from outbox where delivered_at is null and next_at <= ? and ${OF_PRODUCT}
              order by rowid limit ?`)
      .all(now, product, limit) as OutboxRow[];
  }

  /**
   * Issue groups whose first undelivered watch row is backing off (not due yet), with that row's place in line: the
   * group's later rows wait for it, or a retried `claimed` would land after the `pr_open` queued behind it.
   */
  heldGroups(now = Date.now(), product?: string): Map<string, number> {
    const sql = `select json_extract(payload, '$.group') g, min(rowid) seq from outbox
                 where delivered_at is null and next_at > ? and target = 'watch'
                   and json_extract(payload, '$.group') is not null${product === undefined ? "" : ` and ${OF_PRODUCT}`}
                 group by g`;
    const rows = (product === undefined ? this.db.query(sql).all(now) : this.db.query(sql).all(now, product)) as {
      g: string;
      seq: number;
    }[];
    return new Map(rows.map((r) => [r.g, r.seq]));
  }

  backlog(product?: string): number {
    if (product === undefined)
      return (this.db.query("select count(*) n from outbox where delivered_at is null").get() as { n: number }).n;
    return (
      this.db.query(`select count(*) n from outbox where delivered_at is null and ${OF_PRODUCT}`).get(product) as {
        n: number;
      }
    ).n;
  }

  /** `ok`: delivered. `retry`: later, with back-off (1 min doubling to 1 h). `rejected`: refused for good (4xx). */
  mark(id: string, result: "ok" | "retry" | "rejected", error = "", now = Date.now()): void {
    if (result === "ok") {
      this.db.query("update outbox set delivered_at = ?, last_error = null where id = ?").run(now, id);
    } else if (result === "rejected") {
      this.db
        .query("update outbox set attempts = attempts + 1, delivered_at = ?, last_error = ? where id = ?")
        .run(now, `rejected: ${error}`.slice(0, 300), id);
    } else {
      this.db
        .query(
          `update outbox set attempts = attempts + 1, last_error = ?,
           next_at = ? + min(3600000, 60000 * (1 << min(attempts, 6))) where id = ?`,
        )
        .run(error.slice(0, 300), now, id);
    }
  }

  addReport(r: ReportRow): void {
    this.db
      .query(
        `insert into reports (id, product, job, key, severity, text, created_at, sent_at, repeats)
         values ($id, $product, $job, $key, $severity, $text, $created_at, $sent_at, $repeats)
         on conflict (id) do nothing`,
      )
      .run(Object.fromEntries(Object.entries(r).map(([k, v]) => [`$${k}`, v])) as Record<string, string | number>);
  }

  /** The report with this dedupe key created since `sinceMs`, if any. */
  lastReport(key: string, sinceMs: number): ReportRow | null {
    return this.db
      .query("select * from reports where key = ? and created_at >= ? order by created_at desc limit 1")
      .get(key, sinceMs) as ReportRow | null;
  }

  bumpRepeat(id: string): void {
    this.db.query("update reports set repeats = repeats + 1 where id = ?").run(id);
  }

  /** Reports of a product since `sinceMs`; `unsent` keeps only the ones held back (quiet hours, sink down). */
  reports(product: string, sinceMs: number, unsent = false): ReportRow[] {
    return this.db
      .query(
        `select * from reports where product = ? and created_at >= ? and (? = 0 or sent_at is null)
         order by created_at`,
      )
      .all(product, sinceMs, unsent ? 1 : 0) as ReportRow[];
  }

  markSent(id: string, now = Date.now()): void {
    this.db.query("update reports set sent_at = ? where id = ?").run(now, id);
  }

  /** Stats-readable export: every run since `sinceMs`, one JSON file, replaced atomically. */
  exportJson(path: string, sinceMs = 0): number {
    const runs = this.listRuns(sinceMs, 5000);
    writeAtomic(path, JSON.stringify({ schema: 1, generated_at: new Date().toISOString(), runs }));
    return runs.length;
  }

  close(): void {
    this.db.close();
  }
}

function toRecord(r: Row): RunRecord {
  return { ...r, issues: JSON.parse(r.issues) as string[], phases: JSON.parse(r.phases) as Record<string, number> };
}
