import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveJob } from "./src/config.ts";
import {
  fillArgv,
  ledgerAppend,
  ledgerGuard,
  ledgerRead,
  type MailPolicy,
  sendMail,
  siteOf,
} from "./src/effect-tools.ts";
import { carryOut } from "./src/effects.ts";
import type { Exec } from "./src/types.ts";

// Operator-side effect commands (security.md rule 21): who a boxed run's mail may reach, caps, ledger, argv injection.
const dirs: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "kit-effect-tools-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A stand-in transport + mailbox: records sent messages, answers reply lookups from a fixed table. */
function fake(mailbox: Record<string, string> = {}) {
  const sent: string[] = [];
  const exec: Exec = async (cmd, o) => {
    const line = cmd.at(-1) ?? "";
    if (line === "lookup") {
      const from = mailbox[o?.stdin ?? ""];
      return from ? { code: 0, stdout: `${from}\n`, stderr: "" } : { code: 1, stdout: "", stderr: "not found" };
    }
    if (line === "fail") return { code: 75, stdout: "", stderr: "down" };
    sent.push(o?.stdin ?? "");
    return { code: 0, stdout: "", stderr: "" };
  };
  return { exec, sent };
}

const policy = (d: string, over: Partial<MailPolicy> = {}): MailPolicy => ({
  from: "Acme <team@acme.test>",
  replyTo: "team@acme.test",
  transport: "send",
  replyLookup: "lookup",
  allow: { addresses: ["seed@acme.test"], domains: ["*.partner.example"] },
  optouts: join(d, "optouts.txt"),
  log: join(d, "mail.jsonl"),
  perDay: 3,
  ...over,
});
const ctx = (exec: Exec, now = () => Date.parse("2026-12-16T10:00:00Z")) => ({
  exec,
  env: { TOKEN: "s3cr3t-value-123" },
  runId: "r1",
  now,
});

describe("mail effect", () => {
  test("a new mail goes only to an allow-listed recipient; headers are the operator's", async () => {
    const d = temp();
    const f = fake();
    const bad = await sendMail(policy(d), { to: "victim@evil.example", subject: "hi", body: "x" }, ctx(f.exec));
    expect(bad).toEqual({ ok: false, line: "refused: recipient not on the operator's allow list" });
    const ok = await sendMail(
      policy(d),
      { to: "ops@dir.partner.example", subject: "Listing", body: "hello" },
      ctx(f.exec),
    );
    expect(ok.ok).toBe(true);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toContain("From: Acme <team@acme.test>\r\nTo: ops@dir.partner.example\r\n");
    // the log keeps no address or text in clear
    const log = readFileSync(join(d, "mail.jsonl"), "utf8");
    expect(log).not.toContain("ops@dir.partner.example");
    expect(log).not.toContain("hello");
  });

  test("a body written in markdown goes out as clean plain text", async () => {
    const d = temp();
    const f = fake();
    const body = "**Hi** there,\n\n- See [our page](https://acme.test/p) and run `acme go`.";
    const ok = await sendMail(policy(d), { to: "ops@dir.partner.example", subject: "Listing", body }, ctx(f.exec));
    expect(ok.ok).toBe(true);
    expect(f.sent[0]).toContain("\r\n\r\nHi there,\r\n\r\n- See our page (https://acme.test/p) and run acme go.\r\n");
  });

  test("a reply goes to the sender of the operator's message, never to an address the session names", async () => {
    const d = temp();
    const f = fake({
      "<m1@dir.partner.example>": "Dir Team <listings@dir.partner.example>",
      "<own@acme.test>": "team@acme.test",
      "<x@evil.example>": "attacker@evil.example",
    });
    const swap = await sendMail(
      policy(d),
      { inReplyTo: "<m1@dir.partner.example>", to: "victim@evil.example", subject: "s", body: "b" },
      ctx(f.exec),
    );
    expect(swap.line).toBe("refused: to differs from the sender of the replied-to message");
    // the job declares the field as in_reply_to (effect field names are [a-z0-9_]): same rules
    const snake = await sendMail(policy(d), { in_reply_to: "<nope@x.example>", subject: "s", body: "b" }, ctx(f.exec));
    expect(snake.ok).toBe(false);
    const both = await sendMail(
      policy(d),
      { in_reply_to: "<a@x.example>", inReplyTo: "<b@x.example>", subject: "s", body: "b" },
      ctx(f.exec),
    );
    expect(both.line).toBe("refused: in_reply_to and inReplyTo both given");
    const unknown = await sendMail(policy(d), { inReplyTo: "<nope@x.example>", subject: "s", body: "b" }, ctx(f.exec));
    expect(unknown.line).toBe("refused: the replied-to message is not in the mailbox");
    const own = await sendMail(policy(d), { inReplyTo: "<own@acme.test>", subject: "s", body: "b" }, ctx(f.exec));
    expect(own.line).toBe("refused: the replied-to message is our own");
    // an outsider who mails in is no recipient unless the policy says replies may reach any vouched-for sender
    const outsider = await sendMail(policy(d), { inReplyTo: "<x@evil.example>", subject: "s", body: "b" }, ctx(f.exec));
    expect(outsider.line).toBe("refused: reply recipient not on the operator's allow list");
    expect(
      (
        await sendMail(
          policy(d, { replies: "any" }),
          { inReplyTo: "<x@evil.example>", subject: "s", body: "b" },
          ctx(f.exec),
        )
      ).ok,
    ).toBe(true);
    const ok = await sendMail(
      policy(d),
      { inReplyTo: "m1@dir.partner.example", subject: "Your listing", body: "thanks" },
      ctx(f.exec),
    );
    expect(ok.ok).toBe(true);
    expect(f.sent[1]).toContain("To: listings@dir.partner.example\r\n");
    expect(f.sent[1]).toContain("Subject: Re: Your listing\r\n");
    expect(f.sent[1]).toContain(
      "In-Reply-To: <m1@dir.partner.example>\r\nReferences: <m1@dir.partner.example>\r\nAuto-Submitted: auto-replied\r\n",
    );
    expect(f.sent).toHaveLength(2);
  });

  test("header injection, credentials, opt-outs and caps refuse; an in-doubt send still counts", async () => {
    const d = temp();
    const f = fake();
    const p = policy(d, { allow: { domains: ["*.partner.example"] }, perDay: 2 });
    const inj = await sendMail(
      p,
      { to: "a@x.partner.example", subject: "hi\r\nBcc: victim@evil.example", body: "b" },
      ctx(f.exec),
    );
    expect(inj.line).toContain("refused: subject is not one line");
    const sec = await sendMail(
      p,
      { to: "a@x.partner.example", subject: "hi", body: "key s3cr3t-value-123" },
      ctx(f.exec),
    );
    expect(sec.line).toBe("refused: text holds a credential");
    writeFileSync(join(d, "optouts.txt"), "# no mail\nquiet.partner.example\n");
    const oo = await sendMail(p, { to: "b@quiet.partner.example", subject: "hi", body: "b" }, ctx(f.exec));
    expect(oo.line).toBe("refused: recipient opted out");
    const down = await sendMail(
      { ...p, transport: "fail" },
      { to: "a@x.partner.example", subject: "hi", body: "b" },
      ctx(f.exec),
    );
    expect(down).toEqual({ ok: false, line: "transport exit 75" });
    const again = await sendMail(p, { to: "A+second@x.partner.example", subject: "hi", body: "b" }, ctx(f.exec));
    expect(again.line).toBe("refused: recipient already mailed in the last 30 days");
    expect((await sendMail(p, { to: "c@x.partner.example", subject: "hi", body: "b" }, ctx(f.exec))).ok).toBe(true);
    const cap = await sendMail(p, { to: "e@x.partner.example", subject: "hi", body: "b" }, ctx(f.exec));
    expect(cap.line).toBe("refused: 2 sends per day already tried");
    // a log that cannot be counted refuses
    writeFileSync(join(d, "mail.jsonl"), "{torn");
    expect((await sendMail(p, { to: "g@x.partner.example", subject: "hi", body: "b" }, ctx(f.exec))).line).toBe(
      "refused: the send log cannot be read: caps cannot be counted",
    );
  });
});

describe("ledger effect", () => {
  test("latest wins per key, read prints only the listed fields, rules hold", async () => {
    const d = temp();
    const file = join(d, "targets.jsonl");
    const rules = {
      fields: ["id", "domain", "email", "source_url", "status"],
      immutable: ["domain", "email"],
      state: "status",
      transitions: [">drafted", ">skip", "drafted>queued", "drafted>skip", "queued>skip"],
      sameDomain: ["email", "source_url"] as [string, string],
    };
    const rec = (args: Record<string, string>, runId = "r1") => ledgerAppend(file, "id", args, { runId, ...rules });
    await rec({
      id: "t1",
      domain: "stmary.org",
      email: "office@stmary.org",
      source_url: "https://www.stmary.org/mass",
      status: "drafted",
    });
    await rec({ id: "t1", status: "queued" }, "r2");
    await rec({ id: "t2", domain: "widget.co.uk", status: "skip" }, "r2");
    expect(ledgerRead(file, "id", ["id", "domain", "status"])).toEqual([
      { id: "t1", domain: "stmary.org", status: "queued" },
      { id: "t2", domain: "widget.co.uk", status: "skip" },
    ]);
    expect(JSON.stringify(ledgerRead(file, "id", ["id", "status"]))).not.toContain("office@");
    expect(ledgerRead(file, "id", ["id"], [["status", "skip"]])).toEqual([{ id: "t2" }]);
    // a page that names someone else's address, a swapped vetted address, a revived or skipped-back record
    await expect(
      rec({ id: "t3", email: "ceo@victim.example", source_url: "https://evil.example/contact", status: "drafted" }),
    ).rejects.toThrow("not on the domain");
    await expect(rec({ id: "t1", email: "other@stmary.org" })).rejects.toThrow("cannot change");
    await expect(rec({ id: "t2", status: "queued" })).rejects.toThrow("skip -> queued not allowed");
    await expect(rec({ id: "t4", status: "queued" })).rejects.toThrow("(new) -> queued not allowed");
    await expect(rec({ id: "t3", note: "x", status: "drafted" })).rejects.toThrow("not declared");
    await expect(ledgerAppend(file, "id", { id: "t3", run: "forged" }, { runId: "r3" })).rejects.toThrow("not allowed");
    expect(siteOf("www.parish.example.co.uk")).toBe("example.co.uk");
    // a send passes only to the address its queued record holds
    const g = { match: [["to", "email"]] as [string, string][], state: "status", states: ["queued"], drop: ["id"] };
    expect(ledgerGuard(file, "id", { id: "t1", to: "Office@stmary.org", body: "b" }, g)).toEqual({
      to: "Office@stmary.org",
      body: "b",
    });
    expect(() => ledgerGuard(file, "id", { id: "t1", to: "victim@evil.example", body: "b" }, g)).toThrow("differs");
    expect(ledgerGuard(file, "id", { id: "t1", body: "b" }, g)).toEqual({ to: "office@stmary.org", body: "b" });
    expect(() => ledgerGuard(file, "id", { id: "t2", to: "x@widget.co.uk" }, g)).toThrow("status is skip");
    expect(() => ledgerGuard(file, "id", { id: "nope", to: "x@y.example" }, g)).toThrow("no record");
  });
});

describe("argv effect", () => {
  test("fields become whole arguments; option injection and stray fields refuse", () => {
    expect(fillArgv(["ctl", "pause", "{campaign}"], { campaign: "spring-1" })).toEqual(["ctl", "pause", "spring-1"]);
    expect(fillArgv(["wave", "send", "{key}", "{limit:int:1-200}"], { key: "w1", limit: "50" })).toEqual([
      "wave",
      "send",
      "w1",
      "50",
    ]);
    expect(() => fillArgv(["wave", "send", "{key}", "{limit:int:1-200}"], { key: "w1", limit: "9999" })).toThrow(
      "whole number",
    );
    expect(() => fillArgv(["ctl", "pause", "{campaign}"], { campaign: "--all" })).toThrow("starts with '-'");
    expect(() => fillArgv(["ctl", "pause", "{campaign}"], { campaign: "@resp" })).toThrow("starts with '-' or '@'");
    expect(() => fillArgv(["ctl", "pause", "{campaign}"], { campaign: "../../x" })).toThrow("is not a slug");
    expect(() => fillArgv(["ctl", "{verb}"], { verb: "delete" })).toThrow("never a field");
    expect(fillArgv(["ctl", "pause", "{c}", "{why:line}"], { c: "a", why: "bounce rate 3% (x)" })).toEqual([
      "ctl",
      "pause",
      "a",
      "bounce rate 3% (x)",
    ]);
    expect(() => fillArgv(["ctl", "pause", "{c}", "{why:line}"], { c: "a", why: "x\ny" })).toThrow("one line");
    expect(() => fillArgv(["ctl", "pause", "{campaign}"], { campaign: "a", extra: "b" })).toThrow("not placed");
    expect(() => fillArgv(["ctl", "--key={campaign}"], { campaign: "a" })).toThrow("whole argument");
    expect(() => fillArgv(["ctl", "pause", "{campaign}"], {})).toThrow("campaign missing");
  });

  test("the script runs the CLI without a shell", async () => {
    const script = resolve(import.meta.dir, "scripts/effect.ts");
    const p = Bun.spawn(["bun", script, "argv", "--", "echo", "-n", "{v:id}"], {
      stdin: new Blob([JSON.stringify({ v: "a_b-1" })]),
      stdout: "pipe",
    });
    expect(await new Response(p.stdout).text()).toBe("a_b-1");
    expect(await p.exited).toBe(0);
  });
});

test("key `$day`: a repeatable request runs again the next UTC day, once per day; effects get the main checkout", async () => {
  const d = temp();
  const job = resolveJob({
    id: "email",
    kind: "custom",
    effects: {
      pause: { run: "x", max: 1, key: ["campaign", "$day"], args: { campaign: { max: 40, required: true } } },
    },
  });
  const envs: Record<string, string>[] = [];
  const exec: Exec = async (_c, o) => {
    envs.push(o?.env ?? {});
    return { code: 0, stdout: "ok", stderr: "" };
  };
  const at = (t: string) => ({
    stateDir: d,
    product: "acme",
    runId: "r",
    repoDir: "/srv/acme",
    merged: false,
    exec,
    env: {},
    now: () => Date.parse(t),
  });
  const r = [{ op: "pause", args: { campaign: "spring" } }];
  expect(await carryOut(r, job, at("2026-12-16T10:00:00Z"))).toEqual(["[effects] pause ok ok"]);
  expect((await carryOut(r, job, at("2026-12-16T11:00:00Z")))[0]).toContain("carried out (or tried) before");
  expect(await carryOut(r, job, at("2026-12-17T10:00:00Z"))).toEqual(["[effects] pause ok ok"]);
  expect(envs[0]?.KIT_REPO_DIR).toBe("/srv/acme");
});

test("review fixes: reply cap counts replies only, damaged logs refuse, domains, dates, exit codes", async () => {
  const d = temp();
  const f = fake({ "<m@x.partner.example>": "a@x.partner.example" });
  const p = policy(d, { allow: { domains: ["*.partner.example"] }, perDay: 10, repliesPerRecipientDay: 1 });
  expect((await sendMail(p, { to: "a@x.partner.example", subject: "s", body: "b" }, ctx(f.exec))).ok).toBe(true);
  expect((await sendMail(p, { inReplyTo: "<m@x.partner.example>", subject: "s", body: "b" }, ctx(f.exec))).ok).toBe(
    true,
  );
  expect((await sendMail(p, { inReplyTo: "<m@x.partner.example>", subject: "s", body: "b" }, ctx(f.exec))).line).toBe(
    "refused: reply cap for this recipient today",
  );
  // a row of the wrong shape is a damaged log/ledger, not an empty one
  writeFileSync(join(d, "mail.jsonl"), "{}\n");
  expect((await sendMail(p, { to: "z@x.partner.example", subject: "s", body: "b" }, ctx(f.exec))).line).toContain(
    "cannot be read",
  );
  const led = join(d, "l.jsonl");
  writeFileSync(led, '{"other":"x"}\n');
  expect(() => ledgerRead(led, "id", ["id"])).toThrow("cannot be read");
  await expect(ledgerAppend(led, "id", { id: "a" }, { runId: "r" })).rejects.toThrow("cannot be read");
  expect(readFileSync(led, "utf8")).toBe('{"other":"x"}\n');
  expect(siteOf("sales.abc.de")).toBe(siteOf("abc.de"));
  expect(siteOf("mail.parish.org.uk")).toBe("parish.org.uk");
  expect(() => fillArgv(["ctl", "run", "{d:date}"], { d: "2026-02-29" })).toThrow("calendar date");
  expect(fillArgv(["ctl", "run", "{d:date}"], { d: "2028-02-29" })).toEqual(["ctl", "run", "2028-02-29"]);
  const script = resolve(import.meta.dir, "scripts/effect.ts");
  const run = async (args: string[], input: string) => {
    const x = Bun.spawn(["bun", script, ...args], { stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
    return x.exited;
  };
  expect(await run(["argv", "--"], "{}")).toBe(2); // operator's template: usage error
  expect(await run(["argv", "--", "true", "x", "{v}"], JSON.stringify({ v: "-x" }))).toBe(1); // refused request
  expect(await run(["argv", "--", "false", "x"], "{}")).toBe(1); // the CLI's own status
});
