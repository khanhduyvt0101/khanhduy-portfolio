// Typed effects (standard `security.md` rule 21, CONTRACT §7 executor): what a run does outside itself (a mail, a store
// update, a listing) is only REQUESTED by its session, in `.autopilot/effects.json` = `[{op, args}]`. The runner keeps
// the work session's list (later fix or rebase sessions cannot swap it), and after the run, outside any box and with
// its own credentials, checks every request against the job's declared table (`effects` in kit.config.ts, a protected
// path) and carries out the allowed ones with the operator's command. Domain rules (caps, opt-outs, wording) stay in
// that command; this file adds the generic ones: declared op, count, declared single-line string fields with sizes,
// patterns, mail/URL shapes, no runner secret or credential shape, no canary, once per key, per-day cap. Nothing here
// calls a model or waits on another run.

import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants as FS,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canaryHit } from "./trust/decide.ts";
import type { EffectField, EffectSpec, Exec, Job } from "./types.ts";
import { scrub, shell } from "./util.ts";

/** Requests one run may make in all, the time one command may take, and the size of its reference line. */
export const MAX_REQUESTS = 20;
export const EFFECT_TIMEOUT_S = 120;
/** All effects of one run together (a stuck command never keeps the run, or its job lock, for long). */
export const EFFECTS_BUDGET_S = 600;
const REF_MAX = 200;
/**
 * A command's exit code for "refused before anything was handed on" (`effect.ts ledger guard`, before it starts its
 * program): nothing left the machine for certain, so the request's key is free again. Every other failure keeps it.
 */
export const EXIT_NOTHING_DONE = 77;

export interface EffectRequest {
  op: string;
  args: Record<string, string>;
}

export interface Checked {
  ok: EffectRequest[];
  refused: string[];
  /** a canary value somewhere in the file: nothing is carried out and the run is reported as an attack */
  attack: boolean;
}

/** The session's `.autopilot/effects.json` (a regular file, no link followed, capped); null = none written. */
export function readEffects(dir: string): unknown {
  let fd: number;
  try {
    fd = openSync(join(dir, ".autopilot", "effects.json"), FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 64 * 1024) return { invalid: "not a regular file or over 64 KiB" };
    const b = Buffer.alloc(st.size);
    readSync(fd, b, 0, st.size, 0);
    return JSON.parse(b.toString("utf8"));
  } catch {
    return { invalid: "not JSON" };
  } finally {
    closeSync(fd);
  }
}

/** Every string inside a JSON value (depth-capped), as the runner would pass it on. */
export function strings(v: unknown, depth = 0): string[] {
  if (depth > 8) return [];
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap((x) => strings(x, depth + 1));
  if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => [k, ...strings(x, depth + 1)]);
  return [];
}

const globMatch = (host: string, glob: string): boolean =>
  glob.startsWith("*.") ? host.endsWith(glob.slice(1)) && host.length > glob.length - 1 : host === glob;

/** A control character (C0, DEL, line/paragraph separators); `
` and `	` pass only when `multiline`. */
function hasControl(v: string, multiline: boolean): boolean {
  for (const ch of v) {
    const c = ch.codePointAt(0) ?? 0;
    if (multiline && (c === 10 || c === 9)) continue;
    if (c < 32 || c === 127 || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}
const MAIL =
  /^[^\s@<>,;:"()[\]\\]{1,64}@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/i;

/** A field's pattern as it is checked (config compiles it the same way, so a bad one fails when the job loads). */
export const effectPattern = (p: string): RegExp => new RegExp(`^(?:${p})$`, "u");

/**
 * A pattern the runner can match in linear time on session text: no quantifier on a group, no backreference, no
 * lookaround (the shapes that backtrack without bound). A field that needs more is better a fixed list or an email/url.
 */
export const safePattern = (p: string): boolean => !/\)[*+?{]|\\[1-9]|\\k<|\(\?[=!<]/.test(p);

/** Why one field value is refused, or "" when it passes. */
function fieldProblem(name: string, v: unknown, f: EffectField, env: Record<string, string | undefined>): string {
  if (typeof v !== "string") return `${name} is not a string`;
  if (v.length > f.max) return `${name} over ${f.max} characters`;
  if (hasControl(f.multiline ? v.replace(/\r\n/g, "\n") : v, !!f.multiline))
    return `${name} holds ${f.multiline ? "control characters" : "a line break or control character"}`;
  if (f.pattern && !effectPattern(f.pattern).test(v)) return `${name} does not match its pattern`;
  if (f.email) {
    const m = MAIL.exec(v);
    if (!m) return `${name} is not one mail address`;
    const domain = (m[1] ?? "").toLowerCase();
    if (Array.isArray(f.email) && !f.email.some((g) => globMatch(domain, g.toLowerCase())))
      return `${name}: domain not allowed`;
  }
  if (f.url) {
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      return `${name} is not a URL`;
    }
    if (u.protocol !== "https:" || u.username || u.password) return `${name} is not a plain https URL`;
    if (Array.isArray(f.url) && !f.url.some((g) => globMatch(u.hostname.toLowerCase(), g.toLowerCase())))
      return `${name}: host not allowed`;
  }
  // a runner secret value or a credential shape never leaves through an effect
  if (scrub(v, env) !== v) return `${name} holds a credential`;
  return "";
}

/**
 * The requests that may be carried out, and why the others were refused. A canary value anywhere refuses the whole
 * file (`attack`); an unreadable canary file refuses it too (the scan cannot run).
 */
export function checkRequests(
  raw: unknown,
  job: Pick<Job, "effects">,
  o: { canaries: readonly string[]; canaryMissing?: readonly string[]; env?: Record<string, string | undefined> },
): Checked {
  const env = o.env ?? process.env;
  if (raw === null) return { ok: [], refused: [], attack: false };
  if (canaryHit([JSON.stringify(raw), ...strings(raw)].join("\n"), o.canaries))
    return { ok: [], refused: ["effects.json holds a canary value: nothing carried out"], attack: true };
  if (o.canaryMissing?.length)
    return {
      ok: [],
      refused: [`canary file unreadable (${o.canaryMissing.join(", ")}): nothing carried out`],
      attack: false,
    };
  // fixed wording only: nothing the session wrote reaches the run file as text
  if (!Array.isArray(raw)) return { ok: [], refused: ["effects.json: not a JSON array of requests"], attack: false };
  if (raw.length > MAX_REQUESTS)
    return { ok: [], refused: [`effects.json: more than ${MAX_REQUESTS} requests`], attack: false };
  const ok: EffectRequest[] = [];
  const refused: string[] = [];
  const count = new Map<string, number>();
  for (const [i, r] of raw.entries()) {
    // the op is named only when it is a declared one (its name is the operator's, not the session's)
    const named = typeof r?.op === "string" && Object.hasOwn(job.effects, r.op) ? ` ${r.op}` : "";
    const no = (why: string) => refused.push(`#${i + 1}${named}: ${why}`);
    if (!r || typeof r !== "object" || typeof r.op !== "string") {
      no("not {op, args}");
      continue;
    }
    const spec: EffectSpec | undefined = Object.hasOwn(job.effects, r.op) ? job.effects[r.op] : undefined;
    if (!spec) {
      no("op not declared for this job");
      continue;
    }
    const args = r.args;
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      no("args is not an object");
      continue;
    }
    const problems = [
      ...(Object.keys(args).some((k) => !Object.hasOwn(spec.args, k)) ? ["a field not declared for the op"] : []),
      ...Object.entries(spec.args).flatMap(([name, f]) =>
        args[name] === undefined
          ? f.required
            ? [`${name} missing`]
            : []
          : [fieldProblem(name, args[name], f, env)].filter(Boolean),
      ),
    ];
    if (problems.length) {
      no(problems.slice(0, 3).join("; "));
      continue;
    }
    const n = (count.get(r.op) ?? 0) + 1;
    count.set(r.op, n);
    if (n > (spec.max ?? 1)) {
      no(`more than ${spec.max ?? 1} per run`);
      continue;
    }
    ok.push({ op: r.op, args: args as Record<string, string> });
  }
  return { ok, refused, attack: false };
}

export interface LogRow {
  at: number;
  run: string;
  job: string;
  op: string;
  ok: boolean;
  /** written before the command runs: counts for `perDay` whatever happens next */
  attempt?: boolean;
  note: string;
}

const day = (t: number) => new Date(t).toISOString().slice(0, 10);

/** The log's rows; null when it exists but cannot be read (the caller refuses: a cap it cannot count holds). */
export function logRows(file: string): LogRow[] | null {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? [] : null;
  }
  // a torn or malformed line means the log cannot be counted: the caller refuses (never undercounts)
  if (text && !text.endsWith("\n")) return null;
  const rows: LogRow[] = [];
  for (const l of text.split("\n").filter(Boolean)) {
    try {
      rows.push(JSON.parse(l) as LogRow);
    } catch {
      return null;
    }
  }
  return rows;
}

/**
 * The one place a request's key is claimed: its file, or "" when it is taken. Created once and kept (an in-doubt send is
 * never repeated), except after EXIT_NOTHING_DONE.
 */
function claim(dir: string, job: string, r: EffectRequest, spec: EffectSpec, today: string): string {
  const keys = spec.key?.length ? spec.key : Object.keys(spec.args).sort();
  const id = createHash("sha256")
    .update(JSON.stringify([job, r.op, keys.map((k) => (k === "$day" ? today : (r.args[k] ?? null)))]))
    .digest("hex")
    .slice(0, 32);
  try {
    const file = join(dir, id);
    closeSync(openSync(file, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600));
    return file;
  } catch {
    return "";
  }
}

/**
 * Carry out checked requests one after another (a run has at most 20; no lock across runs): the job's run filter
 * (`when`), the per-day cap, the once-per-key claim, then the operator's command with the args as JSON on stdin, in an
 * empty folder, with the runner's environment. Returns the run-file lines; every outcome is logged to
 * `<stateDir>/effects/<product>.jsonl`.
 */
export async function carryOut(
  requests: readonly EffectRequest[],
  job: Pick<Job, "id" | "effects">,
  c: {
    stateDir: string;
    product: string;
    runId: string;
    /** the runner's main checkout (`KIT_REPO_DIR`): where an effect finds the vendored Kit's effect.ts, never the run's tree */
    repoDir?: string;
    merged: boolean;
    exec: Exec;
    env: Record<string, string>;
    /** the run's canary values: a command's output holding one is withheld */
    canaries?: readonly string[];
    now?: () => number;
  },
): Promise<string[]> {
  const now = c.now ?? Date.now;
  const lines: string[] = [];
  if (!requests.length) return lines;
  const base = join(c.stateDir, "effects");
  const claims = join(base, c.product, "claims");
  const file = join(base, `${c.product}.jsonl`);
  try {
    mkdirSync(claims, { recursive: true, mode: 0o700 });
  } catch (e) {
    return [`[effects] decision deny all: cannot keep the effects log (${e instanceof Error ? e.message : e})`];
  }
  // one filter before both sinks: runner secrets and credential shapes redacted, a canary withholds it, one line
  const clean = (t: string) => {
    // the canary check reads the whole original text, before anything is cut or folded
    if (canaryHit(t, c.canaries ?? [])) return "[output withheld: canary]";
    return scrub(t, c.env).replace(/\s+/g, " ").trim().slice(0, REF_MAX);
  };
  const log = (r: EffectRequest, ok: boolean, raw: string) => {
    const note = clean(raw);
    const row: LogRow = { at: now(), run: c.runId, job: job.id, op: r.op, ok, note };
    try {
      appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    } catch {
      // the run file still says it
    }
    lines.push(`[effects] ${r.op} ${ok ? `ok ${note}`.trim() : `decision deny: ${note}`}`);
  };
  const started = now();
  for (const r of requests) {
    const spec = job.effects[r.op];
    if (!spec) continue;
    if (spec.when === "merged" && !c.merged) {
      log(r, false, "only after a merge; this run merged nothing");
      continue;
    }
    if (now() - started >= EFFECTS_BUDGET_S * 1000) {
      log(r, false, `the run's effects time (${EFFECTS_BUDGET_S} s) is used up`);
      continue;
    }
    // one time for this request's day cap, once-per-key claim and attempt row (no split across midnight)
    const at = now();
    const today = day(at);
    if (spec.perDay) {
      // every attempt counts (an in-doubt send is a send); refused requests do not
      const done = logRows(file)?.filter(
        (x) => x.attempt && x.job === job.id && x.op === r.op && day(x.at) === today,
      ).length;
      if (done === undefined) {
        log(r, false, "the effects log cannot be read: the day cap cannot be counted");
        continue;
      }
      if (done >= spec.perDay) {
        log(r, false, `${spec.perDay} per day already tried`);
        continue;
      }
    }
    const claimed = claim(claims, job.id, r, spec, today);
    if (!claimed) {
      log(r, false, "the same request was carried out (or tried) before");
      continue;
    }
    // the attempt is on record before the command runs (a crash after the send still counts for the day)
    try {
      const row: LogRow = { at, run: c.runId, job: job.id, op: r.op, ok: false, attempt: true, note: "started" };
      appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    } catch {
      lines.push(`[effects] ${r.op} decision deny: the effects log cannot be written`);
      continue;
    }
    let cwd = "";
    try {
      cwd = mkdtempSync(join(tmpdir(), "kit-effect-"));
      // never past the run's effects budget
      const left = Math.max(1, Math.floor((EFFECTS_BUDGET_S * 1000 - (now() - started)) / 1000));
      const out = await c.exec(shell(spec.run), {
        cwd,
        env: {
          ...c.env,
          KIT_RUN_ID: c.runId,
          KIT_PRODUCT: c.product,
          KIT_JOB: job.id,
          KIT_EFFECT_OP: r.op,
          ...(c.repoDir ? { KIT_REPO_DIR: c.repoDir } : {}),
        },
        stdin: JSON.stringify(r.args),
        timeoutS: Math.min(EFFECT_TIMEOUT_S, left),
        reap: true,
      });
      const tail = (t: string) => t.trim().split("\n").filter(Boolean).at(-1) ?? "";
      if (out.code === 0) log(r, true, tail(out.stdout));
      else {
        if (out.code === EXIT_NOTHING_DONE) rmSync(claimed, { force: true });
        log(r, false, `command exit ${out.code}${tail(out.stderr) ? `: ${tail(out.stderr)}` : ""}`);
      }
    } catch (e) {
      log(r, false, `command failed to start (${e instanceof Error ? e.name : "error"})`);
    } finally {
      if (cwd) rmSync(cwd, { recursive: true, force: true });
    }
  }
  return lines;
}

/**
 * What a session is told about its job's effects (one line per op with its fields and the values they take: a session
 * that has to guess them gets every request refused); "" when it has none. `last` = `lastEffects`.
 */
export function effectsPromptLines(job: Pick<Job, "effects">, last = ""): string {
  const ops = Object.entries(job.effects);
  if (!ops.length) return "";
  const rule = (f: EffectField) => {
    const only = [f.email, f.url].flatMap((x) => (Array.isArray(x) ? x : []));
    return `${only.length ? `, only ${only.join(", ")}` : ""}${f.pattern ? `, must match ${f.pattern}` : ""}`;
  };
  const field = (n: string, f: EffectField) =>
    `${n}${f.required ? "*" : ""} (${f.email ? "mail address" : f.url ? "https URL" : f.multiline ? "text" : "one line"}, max ${f.max}${rule(f)})`;
  return [
    `- actions outside this run (you hold no credential for them) go ONLY through \`.autopilot/effects.json\`, a JSON array of {"op","args"} (args = strings, * = required, at most ${MAX_REQUESTS}); the runner checks and carries them out after the run and logs refusals:`,
    ...ops.map(
      ([op, e]) =>
        `  - ${op} (max ${e.max ?? 1}${e.when === "merged" ? ", only if the change merges" : ""}): ${Object.entries(
          e.args,
        )
          .map(([n, f]) => field(n, f))
          .join(", ")}`,
    ),
    `  a request is not a result: write "requested" in docs, ledgers and your summary, never "sent" or "done"; done is only what the runner counted${last ? ` (last run that asked, ${last})` : ""}`,
  ].join("\n");
}
