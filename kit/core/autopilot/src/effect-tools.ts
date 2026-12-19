// Operator-side commands for typed effects (standard `security.md` rule 21): what an effect's `run` calls after a boxed
// run, so a product configures a mail sender, a record ledger or an existing CLI instead of writing its own wrapper.
// Every helper reads the request's args as JSON on stdin (the runner already checked op, fields, sizes, patterns and
// secrets) and re-checks what is its own to decide: who may receive a mail, how often, which record key, which argv.
// Nothing here calls a model; nothing here takes a recipient, file or program from the session.

import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants as FS,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { markdownToText } from "./markdown.ts";
import type { Exec } from "./types.ts";
import { scrub, shell } from "./util.ts";

export type Args = Record<string, string>;

/** The request's args: one JSON object of strings (the runner sends exactly that); anything else is refused. */
export function parseArgs(text: string): Args {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error("args on stdin are not JSON");
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("args on stdin are not an object");
  for (const [k, x] of Object.entries(v)) if (typeof x !== "string") throw new Error(`args.${k} is not a string`);
  return v as Args;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
/** No control character (C0, DEL) and no line/paragraph separator: one header-safe line. */
const lineSafe = (s: string) => {
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (c < 32 || c === 127 || c === 0x2028 || c === 0x2029) return false;
  }
  return true;
};

/** A small cross-process lock beside `file` (O_EXCL; a lock older than 60 s is a dead holder's and is taken over). */
export async function withLock<T>(file: string, fn: () => T | Promise<T>): Promise<T> {
  const lock = `${file}.lock`;
  // the holder's own token: a holder never removes a lock that was taken over from it
  const token = `${process.pid}.${randomBytes(8).toString("hex")}`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  for (let i = 0; ; i++) {
    try {
      const fd = openSync(lock, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
      writeSync(fd, token);
      closeSync(fd);
      break;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > 60_000) rmSync(lock, { force: true });
      } catch {
        // gone meanwhile
      }
      if (i > 300) throw new Error(`lock ${lock} held too long`);
      await Bun.sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      if (readFileSync(lock, "utf8") === token) rmSync(lock, { force: true });
    } catch {
      // already gone
    }
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isMailRow = (v: unknown) =>
  isObj(v) &&
  Number.isFinite(v.at) &&
  typeof v.to === "string" &&
  typeof v.attempt === "boolean" &&
  typeof v.reply === "boolean";
const isLedgerRow = (key: string) => (v: unknown) =>
  isObj(v) && typeof v[key] === "string" && Object.values(v).every((x) => typeof x === "string");

/** JSON lines of a log/ledger; null when it exists but cannot be read or holds a torn/bad line (callers refuse). */
export function jsonl<T = Record<string, unknown>>(file: string, valid: (row: unknown) => boolean = isObj): T[] | null {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? [] : null;
  }
  if (text && !text.endsWith("\n")) return null;
  const out: T[] = [];
  for (const l of text.split("\n").filter(Boolean)) {
    let row: unknown;
    try {
      row = JSON.parse(l);
    } catch {
      return null;
    }
    // a row of the wrong shape means the file is damaged: refuse rather than count or merge less than is there
    if (!valid(row)) return null;
    out.push(row as T);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------- mail

export interface MailPolicy {
  /** the sender, e.g. `Acme <team@acme.test>`: fixed by the operator */
  from: string;
  replyTo?: string;
  /** command that reads one RFC 5322 message on stdin and sends it (e.g. a sendmail-compatible `-t -i`) */
  transport: string;
  /** recipients a new (non-reply) mail may go to */
  allow?: { addresses?: string[]; domains?: string[] };
  /**
   * Replies: command that gets a message id on stdin and prints the From address of exactly ONE message in the
   * operator's inbox with that id, and only when that message passed DMARC (aligned From) and is no list, bulk or
   * auto-submitted mail (no List-Id, Precedence bulk/list/junk, Auto-Submitted other than no); else it prints nothing.
   * The recipient of a reply is what it prints, never what the session wrote.
   */
  replyLookup?: string;
  /** who a reply may reach: `allowed` (default) = the allow list too; `any` = any sender the lookup vouches for */
  replies?: "allowed" | "any";
  /** addresses or domains (one per line, `#` comments) that never get mail */
  optouts?: string;
  /** one recipient gets a new (non-reply) mail at most once in this many days (default 30) */
  perRecipientDays?: number;
  /** sends per UTC day for this policy, attempts counted (default 5) */
  perDay?: number;
  /** replies per recipient per UTC day (default 3: a mail loop with an auto-responder stays small) */
  repliesPerRecipientDay?: number;
  /** body characters (default 4000) */
  maxChars?: number;
  /** appended to every body (an opt-out line) */
  footer?: string;
  /** the send log (JSON lines, no address or text in clear) */
  log: string;
}

const MAIL_RE =
  /^[^\s@<>,;:"()[\]\\]{1,64}@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/i;
const MSGID_RE = /^<?[!-;=?-~]{1,250}@[!-;=?-~]{1,250}>?$/;

const domainOf = (addr: string) => (MAIL_RE.exec(addr)?.[1] ?? "").toLowerCase();
/** One address as compared everywhere (allow, opt-out, dedupe): lower case, `+tag` dropped. */
export const normAddr = (addr: string) => {
  const a = addr.trim().toLowerCase();
  const at = a.lastIndexOf("@");
  return at < 0 ? a : `${a.slice(0, at).replace(/\+.*$/, "")}${a.slice(at)}`;
};
const addrIn = (s: string) => s.match(/[^\s<>]+@[^\s<>]+/)?.[0] ?? "";
const globHit = (domain: string, g: string) => {
  const x = g.toLowerCase();
  return x.startsWith("*.") ? domain.endsWith(x.slice(1)) && domain.length > x.length - 1 : domain === x;
};

function allowed(p: MailPolicy, addr: string): boolean {
  const a = normAddr(addr);
  const d = domainOf(a);
  return (
    (p.allow?.addresses ?? []).some((x) => normAddr(x) === a) || (p.allow?.domains ?? []).some((g) => globHit(d, g))
  );
}

export function loadPolicy(file: string): MailPolicy {
  const p = JSON.parse(readFileSync(file, "utf8")) as MailPolicy;
  for (const k of ["from", "transport", "log"] as const)
    if (typeof p[k] !== "string" || !p[k]) throw new Error(`mail policy: ${k} missing`);
  if (!lineSafe(p.from) || (p.replyTo && !lineSafe(p.replyTo)))
    throw new Error("mail policy: header with a line break");
  return p;
}

function optedOut(p: MailPolicy, addr: string): boolean | null {
  if (!p.optouts) return false;
  let text = "";
  try {
    text = readFileSync(p.optouts, "utf8");
  } catch (e) {
    // a list that exists but cannot be read stops the send (an empty view would mail people who said no)
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? false : null;
  }
  const a = normAddr(addr);
  const d = domainOf(a);
  return text
    .split("\n")
    .map((l) => l.replace(/#.*/, "").trim().toLowerCase())
    .filter(Boolean)
    .some((x) => normAddr(x) === a || x === d || (x.startsWith("*.") && globHit(d, x)));
}

/** RFC 2047 for a non-ASCII subject (UTF-8, base64). */
const encodeHeader = (s: string) =>
  /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;

interface MailRow {
  at: number;
  run: string;
  to: string;
  domain: string;
  reply: boolean;
  ok: boolean;
  attempt: boolean;
  note: string;
}

export interface MailResult {
  ok: boolean;
  line: string;
}

/**
 * Send one mail under `p`. args: `subject`, `body` (required); `to` (a new mail: must be on the allow list) or
 * `inReplyTo` (a reply: the recipient comes from `replyLookup`; declared in a job's effect as `in_reply_to`, since
 * effect field names are `[a-z0-9_]`). Returns the one line the effect prints.
 */
export async function sendMail(
  p: MailPolicy,
  args: Args,
  c: { exec: Exec; env: Record<string, string>; runId: string; now?: () => number },
): Promise<MailResult> {
  const now = c.now ?? Date.now;
  const no = (why: string): MailResult => ({ ok: false, line: `refused: ${why}` });
  if (args.in_reply_to !== undefined) {
    if (args.inReplyTo !== undefined) return no("in_reply_to and inReplyTo both given");
    const { in_reply_to, ...rest } = args;
    args = { ...rest, inReplyTo: in_reply_to };
  }
  const known = new Set(["to", "subject", "body", "inReplyTo"]);
  if (Object.keys(args).some((k) => !known.has(k))) return no("unknown field");
  const subject = args.subject ?? "";
  const body = (args.body ?? "").replace(/\r\n/g, "\n");
  if (!subject.trim() || !body.trim()) return no("subject and body are required");
  if (!lineSafe(subject) || subject.length > 200) return no("subject is not one line of at most 200 characters");
  if (body.length > (p.maxChars ?? 4000)) return no(`body over ${p.maxChars ?? 4000} characters`);
  if (scrub(`${subject}\n${body}`, c.env) !== `${subject}\n${body}`) return no("text holds a credential");

  let to = "";
  let reply = "";
  if (args.inReplyTo !== undefined) {
    if (!p.replyLookup) return no("this policy sends no replies");
    reply = args.inReplyTo.trim();
    if (!MSGID_RE.test(reply)) return no("inReplyTo is not a message id");
    if (!reply.startsWith("<")) reply = `<${reply}>`;
    const out = await c.exec(shell(p.replyLookup), { stdin: reply, env: c.env, timeoutS: 30 });
    const found = out.stdout.trim().split("\n").filter(Boolean);
    if (out.code !== 0 || found.length !== 1) return no("the replied-to message is not in the mailbox");
    to = (found[0] ?? "").trim().replace(/^.*<([^<>]+)>\s*$/, "$1");
    if (!MAIL_RE.test(to)) return no("the replied-to message has no usable sender");
    // the session may name the recipient only to be told it differs (it never chooses it)
    if (args.to !== undefined && args.to.toLowerCase() !== to.toLowerCase())
      return no("to differs from the sender of the replied-to message");
    // never answer our own mail or domain (a Sent-folder id, a loop through our own address)
    const own = [p.from, p.replyTo ?? ""].map((x) => domainOf(addrIn(x))).filter(Boolean);
    if (own.includes(domainOf(to))) return no("the replied-to message is our own");
    if ((p.replies ?? "allowed") === "allowed" && !allowed(p, to))
      return no("reply recipient not on the operator's allow list");
  } else {
    to = (args.to ?? "").trim();
    if (!MAIL_RE.test(to)) return no("to is not one mail address");
    if (!allowed(p, to)) return no("recipient not on the operator's allow list");
  }
  const oo = optedOut(p, to);
  if (oo === null) return no("the opt-out list cannot be read");
  if (oo) return no("recipient opted out");

  const t = now();
  const day = (x: number) => new Date(x).toISOString().slice(0, 10);
  const toH = hash(normAddr(to));
  const id = `<${randomBytes(12).toString("hex")}.${t}@${domainOf(addrIn(p.from)) || "localhost"}>`;
  const row = (at: number, ok: boolean, note: string, attempt: boolean): MailRow => ({
    at,
    run: c.runId,
    to: toH,
    domain: domainOf(to),
    reply: !!reply,
    ok,
    attempt,
    note,
  });
  // count and reserve under the lock (one timestamp for the decision and the attempt row); send outside it
  const refusal = await withLock(p.log, () => {
    const rows = jsonl<MailRow>(p.log, isMailRow);
    if (rows === null) return "the send log cannot be read: caps cannot be counted";
    const attempts = rows.filter((r) => r.attempt);
    if (attempts.filter((r) => day(r.at) === day(t)).length >= (p.perDay ?? 5))
      return `${p.perDay ?? 5} sends per day already tried`;
    if (reply) {
      const n = attempts.filter((r) => r.reply && r.to === toH && day(r.at) === day(t)).length;
      if (n >= (p.repliesPerRecipientDay ?? 3)) return "reply cap for this recipient today";
    } else {
      const since = t - (p.perRecipientDays ?? 30) * 86_400_000;
      if (attempts.some((r) => r.to === toH && !r.reply && r.at >= since))
        return `recipient already mailed in the last ${p.perRecipientDays ?? 30} days`;
    }
    // the attempt is on record before the transport runs (an in-doubt send still counts)
    appendFileSync(p.log, `${JSON.stringify(row(t, false, `started ${id}`, true))}\n`, { mode: 0o600 });
    return "";
  });
  if (refusal) return no(refusal);
  const subj = reply && !/^re:/i.test(subject) ? `Re: ${subject}` : subject;
  const headers = [
    `From: ${p.from}`,
    `To: ${to}`,
    ...(p.replyTo ? [`Reply-To: ${p.replyTo}`] : []),
    `Subject: ${encodeHeader(subj)}`,
    `Date: ${new Date(t).toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${id}`,
    // RFC 3834: an auto-responder does not answer it (no mail loop)
    ...(reply ? [`In-Reply-To: ${reply}`, `References: ${reply}`, "Auto-Submitted: auto-replied"] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
  ];
  // the mail is plain text: markdown the session wrote reads as prose (no raw `**`, `#`, `[x](y)`; lists keep `- `)
  const text = `${markdownToText(body, { breaks: true }).trimEnd()}${p.footer ? `\n\n${p.footer}` : ""}\n`;
  const out = await c.exec(shell(p.transport), {
    stdin: `${headers.join("\r\n")}\r\n\r\n${text.replace(/\n/g, "\r\n")}`,
    env: c.env,
    timeoutS: 60,
  });
  const ok = out.code === 0;
  await withLock(p.log, () =>
    appendFileSync(
      p.log,
      `${JSON.stringify(row(now(), ok, ok ? `sent ${id}` : `transport exit ${out.code}`, false))}\n`,
      {
        mode: 0o600,
      },
    ),
  );
  return ok ? { ok, line: `sent ${id}` } : { ok, line: `transport exit ${out.code}` };
}

// -------------------------------------------------------------------------------------------------------------- ledger

/** Keys and field names a ledger takes (plain words: nothing that changes a JSON object's shape). */
const FIELD_RE = /^[a-z][a-z0-9_]{0,39}$/;
/** A ledger file stays small (a weekly list, a status table): past this an append refuses. */
export const LEDGER_MAX_BYTES = 5 * 1024 * 1024;

export interface LedgerRules {
  /** args that may be stored (default: any plain field name) */
  fields?: string[];
  /** fields a later record for the same key may not change (a vetted address stays the address) */
  immutable?: string[];
  /** the state field and its allowed moves: `>a` = a new key may start at a, `a>b` = a may become b */
  state?: string;
  transitions?: string[];
  /** `addr,url`: the address's domain must be the URL host's domain (no address taken from someone else's page) */
  sameDomain?: [string, string];
}

/** Generic second-level labels under a country code (co.uk, com.au, ac.jp, org.br ...). */
const SECOND_LEVEL = new Set([
  "co",
  "com",
  "net",
  "org",
  "gov",
  "edu",
  "ac",
  "or",
  "ne",
  "go",
  "gob",
  "mil",
  "nom",
  "sch",
  "gv",
  "ltd",
  "plc",
]);

/**
 * The domain two names share as an organisation: the last two labels, three when the second-to-last is a generic
 * second level under a country code (co.uk). An approximation without the public suffix list: it may refuse a real
 * match (the record is then skipped), never join two organisations under one generic suffix.
 */
export function siteOf(host: string): string {
  const l = host.toLowerCase().replace(/\.$/, "").split(".");
  const n = l.length >= 3 && (l.at(-1) ?? "").length === 2 && SECOND_LEVEL.has(l.at(-2) ?? "") ? 3 : 2;
  return l.slice(-n).join(".");
}

function latestOf(rows: Args[], key: string): Map<string, Args> {
  const latest = new Map<string, Args>();
  for (const r of rows) {
    const id = r[key];
    if (typeof id !== "string") continue;
    latest.set(id, { ...(latest.get(id) ?? {}), ...r });
  }
  return latest;
}

/**
 * Append one record (`args` + `at` + `run`) to `file`; `key` names the field that identifies it (a later record with
 * the same key is an update: latest wins on read), under the operator's rules (fields, immutable, state moves).
 */
export async function ledgerAppend(
  file: string,
  key: string,
  args: Args,
  c: { runId: string; now?: () => number } & LedgerRules,
): Promise<string> {
  if (!FIELD_RE.test(key)) throw new Error("ledger: bad key name");
  for (const k of Object.keys(args)) {
    if (!FIELD_RE.test(k) || k === "at" || k === "run") throw new Error(`ledger: field ${k} not allowed`);
    if (c.fields && !c.fields.includes(k)) throw new Error(`ledger: field ${k} not declared`);
  }
  const id = args[key];
  if (!id?.trim()) throw new Error(`ledger: ${key} missing`);
  return withLock(file, () => {
    const rows = jsonl<Args>(file, isLedgerRow(key));
    if (rows === null) throw new Error("ledger: file cannot be read (torn or bad line)");
    const before = latestOf(rows, key).get(id);
    const after = { ...(before ?? {}), ...args };
    for (const f of c.immutable ?? [])
      if (before?.[f] !== undefined && args[f] !== undefined && args[f] !== before[f])
        throw new Error(`ledger: ${f} of ${key}=${id.slice(0, 40)} cannot change`);
    if (c.state) {
      const from = before?.[c.state];
      const to = after[c.state];
      if (to === undefined) throw new Error(`ledger: ${c.state} missing`);
      if (from !== to && !(c.transitions ?? []).includes(`${from ?? ""}>${to}`))
        throw new Error(`ledger: ${c.state} ${from ?? "(new)"} -> ${to} not allowed`);
    }
    if (c.sameDomain) {
      const [af, uf] = c.sameDomain;
      const addr = after[af];
      if (addr) {
        let host = "";
        try {
          const u = new URL(after[uf] ?? "");
          host = u.protocol === "https:" || u.protocol === "http:" ? u.hostname : "";
        } catch {
          // no URL: refused below
        }
        if (!host || siteOf(domainOf(addr)) !== siteOf(host))
          throw new Error(`ledger: ${af} is not on the domain of ${uf}`);
      }
    }
    const line = `${JSON.stringify({ ...args, at: new Date((c.now ?? Date.now)()).toISOString(), run: c.runId })}\n`;
    let size = 0;
    try {
      size = statSync(file).size;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw new Error("ledger: file cannot be read");
    }
    if (size + Buffer.byteLength(line, "utf8") > LEDGER_MAX_BYTES) throw new Error("ledger: file over its size cap");
    appendFileSync(file, line, { mode: 0o600 });
    return `recorded ${key}=${id.slice(0, 80)}`;
  });
}

/** The latest record per key with only `fields` (in that order), optionally filtered `field=value`. */
export function ledgerRead(file: string, key: string, fields: string[], where: [string, string][] = []): Args[] {
  const rows = jsonl<Args>(file, isLedgerRow(key));
  if (rows === null) throw new Error("ledger: file cannot be read (torn or bad line)");
  return [...latestOf(rows, key).values()]
    .filter((r) => where.every(([f, v]) => r[f] === v))
    .map((r) => Object.fromEntries(fields.filter((f) => typeof r[f] === "string").map((f) => [f, r[f] as string])));
}

/**
 * Bind a request to its ledger record before another effect command gets it: the record `args[key]` must exist (and be
 * in one of `states`), every `arg=field` pair must equal the record's value, and `drop` fields are removed from what
 * is passed on. Returns the args for the next command.
 */
export function ledgerGuard(
  file: string,
  key: string,
  args: Args,
  g: { match: [string, string][]; state?: string; states?: string[]; drop?: string[] },
): Args {
  const rows = jsonl<Args>(file, isLedgerRow(key));
  if (rows === null) throw new Error("ledger: file cannot be read (torn or bad line)");
  const id = args[key];
  const rec = id ? latestOf(rows, key).get(id) : undefined;
  if (!rec) throw new Error(`ledger: no record ${key}=${(id ?? "").slice(0, 40)}`);
  if (g.state && g.states?.length && !g.states.includes(rec[g.state] ?? ""))
    throw new Error(`ledger: ${g.state} is ${rec[g.state] ?? "(none)"}`);
  const out = { ...args };
  for (const [a, f] of g.match) {
    const want = rec[f];
    if (want === undefined) throw new Error(`ledger: the record has no ${f}`);
    // left out = taken from the record (the session need not know it); given = must be the record's
    if (args[a] === undefined) out[a] = want;
    else if (normAddr(args[a]) !== normAddr(want)) throw new Error(`ledger: ${a} differs from the record's ${f}`);
  }
  for (const d of g.drop ?? []) delete out[d];
  return out;
}

// ---------------------------------------------------------------------------------------------------------------- argv

/** Placeholder types (`{name:type}`); the default `slug` keeps every value a plain word. */
const ARG_TYPES: Record<string, RegExp> = {
  slug: /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/,
  id: /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/,
  date: /^20[0-9]{2}-[01][0-9]-[0-3][0-9]$/,
};

function argValue(name: string, type: string, v: string | undefined): string {
  if (v === undefined || v === "") throw new Error(`argv: ${name} missing`);
  if (/^[-@]/.test(v)) throw new Error(`argv: ${name} starts with '-' or '@'`);
  const int = /^int:(\d+)-(\d+)$/.exec(type);
  if (int) {
    if (!/^[0-9]{1,9}$/.test(v) || Number(v) < Number(int[1]) || Number(v) > Number(int[2]))
      throw new Error(`argv: ${name} is not a whole number ${int[1]}-${int[2]}`);
    return v;
  }
  if (type === "line") {
    // one printable line (a reason, a note): still one argument, never an option
    if (v.length > 200 || !lineSafe(v)) throw new Error(`argv: ${name} is not one line of at most 200 characters`);
    return v;
  }
  const re = ARG_TYPES[type];
  if (!re) throw new Error(`argv: unknown type ${type}`);
  if (!re.test(v)) throw new Error(`argv: ${name} is not a ${type}`);
  if (type === "date" && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v)
    throw new Error(`argv: ${name} is not a calendar date`);
  return v;
}

/**
 * An existing operator CLI as an effect: `template` is the operator's argv where an entry that is exactly
 * `{field}` / `{field:type}` (slug = default, id, date, line, int:<min>-<max>) becomes that field's value as ONE argument
 * (never through a shell). The program and the first argument (the verb) are always literal; a value starting with `-`
 * or `@`, an unknown, missing or empty field, or a field the template does not place is refused.
 */
/** The operator's template alone (no request values): a bad one is a usage error, not a refusal. */
export function checkTemplate(template: string[]): void {
  if (template.length < 2) throw new Error("argv: needs a literal program and verb");
  template.forEach((t, i) => {
    const m = /^\{([a-zA-Z][a-zA-Z0-9_]{0,39})(?::([a-z]+(?::\d+-\d+)?))?\}$/.exec(t);
    if (!m) {
      if (/[{}]/.test(t)) throw new Error("argv: a placeholder must be a whole argument");
      return;
    }
    if (i < 2) throw new Error("argv: the program and verb are never a field");
    const type = m[2] ?? "slug";
    if (!/^int:\d+-\d+$/.test(type) && type !== "line" && !ARG_TYPES[type])
      throw new Error(`argv: unknown type ${type}`);
  });
}

export function fillArgv(template: string[], args: Args): string[] {
  checkTemplate(template);
  const used = new Set<string>();
  const out = template.map((t, i) => {
    const m = /^\{([a-zA-Z][a-zA-Z0-9_]{0,39})(?::([a-z]+(?::\d+-\d+)?))?\}$/.exec(t);
    if (!m) {
      if (/[{}]/.test(t)) throw new Error("argv: a placeholder must be a whole argument");
      return t;
    }
    if (i < 2) throw new Error("argv: the program and verb are never a field");
    const name = m[1] as string;
    used.add(name);
    return argValue(name, m[2] ?? "slug", args[name]);
  });
  for (const k of Object.keys(args)) if (!used.has(k)) throw new Error(`argv: field ${k} not placed`);
  return out;
}
