#!/usr/bin/env bun
/**
 * Operator-side commands for typed effects (standard `security.md` rule 21): put one of these in an effect's `run` in
 * kit.config.ts with the main checkout's path, e.g. `bun "$KIT_REPO_DIR/kit/core/autopilot/scripts/effect.ts" ...`
 * (never a path in the run's tree); the runner pipes the checked request args (JSON) on stdin after the run.
 *
 *   effect.ts mail --policy <file.json>
 *       one plain-text mail under an operator policy (sender, transport command, allow list, reply lookup,
 *       opt-outs, caps, log). args: subject, body, and `to` (allow-listed) or `inReplyTo` (recipient = the sender
 *       of that inbox message, vouched for by the operator's lookup). Prints `sent <message-id>`; exit 1 `refused: ...`.
 *   effect.ts ledger append --file <f.jsonl> --key <field> [--fields a,b] [--immutable a,b]
 *                          [--state <field> --transitions '>new,new>done,...'] [--same-domain <addr>,<url>]
 *       append the args as one record (+ at, run); a later record with the same key updates it, within the rules.
 *   effect.ts ledger read --file <f.jsonl> --key <field> --fields a,b [--where f=v]...
 *       (no stdin; for a job's `sandbox.prefetch`) the latest record per key, only the listed fields, JSON lines.
 *       List only fields whose values are constrained (ids, enums, domains): free text read back is stored injection.
 *   effect.ts ledger guard --file <f.jsonl> --key <field> --match arg=field[,..] [--state f --in a,b] [--drop a,b]
 *                         -- <program> <args...>
 *       pass the request on (JSON on stdin) only when it matches its ledger record (e.g. the mail goes to the address
 *       the record holds, the record is `queued`). Refused = exit 77, the program never started (the request may be
 *       asked again); the program's own 77 is passed on as 1, so a send that ran is never taken for one that did not.
 *   effect.ts argv -- <program> <verb> <arg|{field}|{field:type}>...
 *       run an existing CLI with each field as one whole argument (no shell; types slug (default), id, date,
 *       line (one printable line), int:<min>-<max>; values starting with '-' or '@' refused).
 *   effect.ts mailbox lookup [--account A] [--folder INBOX] [--window 200]
 *       a mail policy's `replyLookup`: a Message-ID on stdin; prints the From address of exactly one message of the
 *       folder with that id, only when it is DMARC-authenticated (a DKIM signature of the From domain's organisation
 *       that verifies against DNS) and no list, bulk or auto-submitted mail; else prints nothing, exit 1.
 *   effect.ts mailbox list [--account A] [--folder INBOX] [--window 200] [--since YYYY-MM-DD] [--domains a,b@c|@file]
 *                          [--subject <regex>] [--own a,b] [--handled <ledger.jsonl> --key <field>] [--limit 20]
 *                          [--max-chars 2000]
 *       (no stdin; for a job's `sandbox.prefetch`) matching messages as JSON lines: messageId, date, from, subject,
 *       replyable (would pass the lookup), why, text. Sender (an address, or a domain with its subdomains) OR subject
 *       match; already handled ids skipped.
 *   The mailbox is read with a himalaya-compatible CLI (`KIT_MAILBOX_CLI`, default `himalaya`), as argv, read-only.
 *
 * Exit 2 = bad usage or policy. KIT_RUN_ID (set by the runner) goes into logs and records.
 */
import { readFileSync } from "node:fs";
import {
  checkTemplate,
  fillArgv,
  ledgerAppend,
  ledgerGuard,
  ledgerRead,
  loadPolicy,
  parseArgs,
  sendMail,
} from "../src/effect-tools.ts";
import { EXIT_NOTHING_DONE } from "../src/effects.ts";
import { bareId, listMessages, lookup, type MailboxCli } from "../src/mailbox.ts";
import { realExec } from "../src/util.ts";

const all = process.argv.slice(2);
const dd = all.indexOf("--");
const argv = dd < 0 ? all : all.slice(0, dd);
const tail = dd < 0 ? [] : all.slice(dd + 1);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? undefined : argv[i + 1];
};
const list = (name: string) => flag(name)?.split(",").filter(Boolean);
const flags = (name: string): string[] =>
  argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] ? [argv[i + 1] as string] : []));
const die = (msg: string, code = 2): never => {
  console.error(`effect: ${msg}`);
  process.exit(code);
};
const pairs = (v: string[] | undefined): [string, string][] =>
  (v ?? []).map((w) => {
    const i = w.indexOf("=");
    return i > 0 ? ([w.slice(0, i), w.slice(i + 1)] as [string, string]) : die(`bad pair ${w}`);
  });
const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
const runId = process.env.KIT_RUN_ID ?? "manual";
const stdinArgs = () => {
  try {
    return parseArgs(readFileSync(0, "utf8"));
  } catch (e) {
    return die(e instanceof Error ? e.message : String(e));
  }
};
const fail = (e: unknown): never => die(e instanceof Error ? e.message : String(e), 1);

async function main(): Promise<void> {
  const [cmd, sub] = argv;
  if (cmd === "mail") {
    let policy: ReturnType<typeof loadPolicy>;
    try {
      policy = loadPolicy(flag("policy") ?? die("mail needs --policy <file>"));
    } catch (e) {
      return die(e instanceof Error ? e.message : String(e));
    }
    const r = await sendMail(policy, stdinArgs(), { exec: realExec, env, runId });
    console.log(r.line);
    process.exit(r.ok ? 0 : 1);
  }
  if (cmd === "ledger" && (sub === "append" || sub === "read" || sub === "guard")) {
    const file = flag("file") ?? die("ledger needs --file");
    const key = flag("key") ?? die("ledger needs --key");
    if (sub === "append") {
      const sd = list("same-domain");
      if (sd && sd.length !== 2) die("--same-domain wants <addr field>,<url field>");
      try {
        console.log(
          await ledgerAppend(file, key, stdinArgs(), {
            runId,
            fields: list("fields"),
            immutable: list("immutable"),
            state: flag("state"),
            transitions: list("transitions"),
            sameDomain: sd as [string, string] | undefined,
          }),
        );
        return;
      } catch (e) {
        return fail(e);
      }
    }
    if (sub === "read") {
      const fields = list("fields") ?? die("ledger read needs --fields");
      try {
        for (const r of ledgerRead(file, key, fields, pairs(flags("where")))) console.log(JSON.stringify(r));
      } catch (e) {
        return fail(e);
      }
      return;
    }
    if (tail.length < 1) die("ledger guard needs -- <program> <args...>");
    let out: Record<string, string>;
    try {
      out = ledgerGuard(file, key, stdinArgs(), {
        match: pairs(list("match")),
        state: flag("state"),
        states: list("in"),
        drop: list("drop"),
      });
    } catch (e) {
      return die(e instanceof Error ? e.message : String(e), EXIT_NOTHING_DONE);
    }
    const p = Bun.spawn(tail, { stdin: new Blob([JSON.stringify(out)]), stdout: "inherit", stderr: "inherit", env });
    const code = await p.exited;
    process.exit(code === EXIT_NOTHING_DONE ? 1 : code);
  }
  if (cmd === "mailbox" && (sub === "lookup" || sub === "list")) {
    const cli: MailboxCli = {
      program: (process.env.KIT_MAILBOX_CLI ?? "himalaya").split(" ").filter(Boolean),
      account: flag("account"),
      folder: flag("folder") ?? "INBOX",
    };
    const window = Number(flag("window") ?? 200);
    if (!Number.isInteger(window) || window < 1 || window > 1000) die("--window wants 1-1000");
    if (sub === "lookup") {
      const id = readFileSync(0, "utf8").trim();
      const r = await lookup(cli, id, { window });
      if (!r.from) {
        console.error(`effect: mailbox lookup: ${r.why}`);
        process.exit(1);
      }
      console.log(r.from);
      return;
    }
    const words = (v: string | undefined) =>
      v === undefined
        ? undefined
        : (v.startsWith("@") ? readFileSync(v.slice(1), "utf8").replace(/#.*$/gm, "") : v)
            .split(/[\s,]+/)
            .map((x) => x.trim().toLowerCase())
            .filter(Boolean);
    let skip: Set<string> | undefined;
    const handled = flag("handled");
    if (handled) {
      const key = flag("key") ?? die("--handled needs --key <field>");
      try {
        skip = new Set(ledgerRead(handled, key, [key]).map((r) => bareId(r[key] ?? "")));
      } catch (e) {
        return fail(e);
      }
    }
    const since = flag("since");
    if (since && !/^20[0-9]{2}-[01][0-9]-[0-3][0-9]$/.test(since)) die("--since wants YYYY-MM-DD");
    let subject: RegExp | undefined;
    try {
      subject = flag("subject") ? new RegExp(flag("subject") as string, "i") : undefined;
    } catch {
      die("--subject is not a regular expression");
    }
    try {
      const rows = await listMessages(
        cli,
        {
          since,
          domains: words(flag("domains")),
          subject,
          own: words(flag("own")),
          skip,
          limit: Number(flag("limit") ?? 20),
          maxChars: Number(flag("max-chars") ?? 2000),
        },
        { window },
      );
      for (const r of rows) console.log(JSON.stringify(r));
    } catch (e) {
      return fail(e);
    }
    return;
  }
  if (cmd === "argv") {
    try {
      checkTemplate(tail);
    } catch (e) {
      return die(e instanceof Error ? e.message : String(e));
    }
    let cmdline: string[] = [];
    try {
      cmdline = fillArgv(tail, stdinArgs());
    } catch (e) {
      return fail(e);
    }
    const p = Bun.spawn(cmdline, { stdin: "ignore", stdout: "inherit", stderr: "inherit", env });
    process.exit(await p.exited);
  }
  die(
    "usage: effect.ts mail --policy F | ledger append|read|guard --file F --key K ... | argv -- prog verb {field}... |" +
      " mailbox lookup|list [--account A] ...",
  );
}

await main();
