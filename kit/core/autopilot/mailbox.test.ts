import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  canonBody,
  decodeWords,
  listMessages,
  lookup,
  type MailboxCli,
  messageText,
  parseMessage,
  parseTxtAnswer,
  type RunArgv,
  vouch,
} from "./src/mailbox.ts";

// The operator's mailbox for reply effects (security.md rule 21): a reply goes only to the sender of ONE inbox message
// whose From is DKIM-authenticated for its organisation (DMARC), never list/bulk/auto mail.

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const P = publicKey.export({ type: "spki", format: "der" }).toString("base64");
// a 2048-bit key published as two character-strings, as DNS hosts do
const resolve = async (name: string) =>
  name === "s1._domainkey.mail.acme.test" ? [[`v=DKIM1; k=rsa; p=${P.slice(0, 200)}`, P.slice(200)]] : [];

const BODY = "Hello  there \r\n\r\nYour listing is live.\r\n\r\n\r\n";
/**
 * A message signed by hand (relaxed/relaxed): the canonical forms below are written out literally, not produced by
 * the code under test.
 */
function signed(o: { from?: string; extra?: string[]; tags?: string; body?: string; h?: string } = {}) {
  const from = o.from ?? "Jane Roe <jane@mail.acme.test>";
  const bh = createHash("sha256").update("Hello there\r\n\r\nYour listing is live.\r\n").digest("base64");
  const h = o.h ?? "from:subject:message-id";
  const sigTags = `v=1; a=rsa-sha256; c=relaxed/relaxed; d=mail.acme.test; s=s1; h=${h}; bh=${bh}${o.tags ?? ""}; b=`;
  const canon =
    `from:${from}\r\nsubject:Re: your listing\r\nmessage-id:<m1@mail.acme.test>\r\n` + `dkim-signature:${sigTags}`;
  const b = sign("sha256", Buffer.from(canon), privateKey).toString("base64");
  const head = [
    `DKIM-Signature: ${sigTags.replace("; bh=", ";\r\n\tbh=")}${b.slice(0, 60)}\r\n\t${b.slice(60)}`,
    `From:  ${from}`,
    "Subject: Re:   your listing ",
    "Message-ID: <m1@mail.acme.test>",
    ...(o.extra ?? []),
  ];
  return `${head.join("\r\n")}\r\n\r\n${o.body ?? BODY}`;
}

describe("vouch (DMARC-aligned DKIM)", () => {
  test("a hand-signed message passes; a changed body, header or foreign signer does not", async () => {
    expect(await vouch(parseMessage(signed()), resolve)).toEqual({
      ok: true,
      from: "jane@mail.acme.test",
      why: "dkim pass, aligned",
    });
    // body changed after signing
    const changed = signed().replace("live.", "live. Reply to bob@evil.test");
    expect((await vouch(parseMessage(changed), resolve)).why).toContain("body hash differs");
    // a signed header changed
    const subj = signed().replace("Re:   your listing", "Re: urgent");
    expect((await vouch(parseMessage(subj), resolve)).why).toContain("does not verify");
    // From of another organisation, signature still of acme.test: not aligned
    const other = await vouch(parseMessage(signed({ from: "x@other.test" })), resolve);
    expect(other.ok).toBe(false);
    // a second From
    expect((await vouch(parseMessage(signed({ extra: ["From: b@evil.test"] })), resolve)).why).toBe(
      "not exactly one From address",
    );
    // no key in DNS
    expect((await vouch(parseMessage(signed()), async () => [])).why).toContain("no key record");
    // review fixes (RFC 6376): h= naming the signature itself or a header that is absent, an extension tag holding
    // `:b=`, a PKCS#1 key record
    expect(
      (await vouch(parseMessage(signed({ h: "from:subject:message-id:dkim-signature:x-none" })), resolve)).ok,
    ).toBe(true); // the signature itself and absent headers add nothing to the signed input
    expect((await vouch(parseMessage(signed({ tags: "; foo=a:b=x" })), resolve)).ok).toBe(true);
    const pkcs1 = publicKey.export({ type: "pkcs1", format: "der" }).toString("base64");
    expect((await vouch(parseMessage(signed()), async () => [[`k=rsa; p=${pkcs1}`]])).ok).toBe(true);
  });

  test("list, bulk and auto-submitted mail and l= signatures are refused; headers a sender writes count for nothing", async () => {
    for (const [h, why] of [
      ["List-Id: <news.acme.test>", "list mail"],
      ["List-Unsubscribe: <mailto:u@acme.test>", "list mail"],
      ["Precedence: bulk", "bulk mail"],
      ["Auto-Submitted: auto-replied", "auto-submitted mail"],
    ] as const)
      expect((await vouch(parseMessage(signed({ extra: [h] })), resolve)).why).toBe(why);
    expect((await vouch(parseMessage(signed({ extra: ["Auto-Submitted: no"] })), resolve)).ok).toBe(true);
    expect((await vouch(parseMessage(signed({ tags: "; l=10" })), resolve)).why).toContain("l=");
    const unsigned =
      "From: jane@mail.acme.test\r\nAuthentication-Results: mx; dmarc=pass\r\nX-DKIM: status='pass'\r\n\r\nhi\r\n";
    expect((await vouch(parseMessage(unsigned), resolve)).why).toBe("no DKIM signature");
  });

  test("body canonicalization (RFC 6376 3.4)", () => {
    expect(canonBody("a  b \r\n\r\n", true)).toBe("a b\r\n");
    expect(canonBody("", true)).toBe("");
    expect(canonBody("", false)).toBe("\r\n");
    expect(canonBody("a \r\n\r\n", false)).toBe("a \r\n");
  });
});

test("DNS TXT answers keep a record's strings together", () => {
  const name = Buffer.from([1, 0x61, 0]);
  const head = Buffer.from([0x12, 0x34, 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0]);
  const q = Buffer.concat([name, Buffer.from([0, 16, 0, 1])]);
  const rdata = Buffer.concat([Buffer.from([3]), Buffer.from("p=A"), Buffer.from([2]), Buffer.from("BC")]);
  const ans = Buffer.concat([Buffer.from([0xc0, 12, 0, 16, 0, 1, 0, 0, 0, 60, 0, rdata.length]), rdata]);
  expect(parseTxtAnswer(Buffer.concat([head, q, ans]), 0x1234)).toEqual({ truncated: false, records: [["p=A", "BC"]] });
  expect(() => parseTxtAnswer(Buffer.concat([head, q, ans]), 1)).toThrow("another query");
  // a CNAME in the answer: only the TXT of its target counts, not another name's
  const head3 = Buffer.from([0x12, 0x34, 0x81, 0x80, 0, 1, 0, 3, 0, 0, 0, 0]);
  const cname = Buffer.concat([Buffer.from([0xc0, 12, 0, 5, 0, 1, 0, 0, 0, 60, 0, 3, 1, 0x62, 0])]);
  const other = Buffer.concat([Buffer.from([1, 0x7a, 0, 0, 16, 0, 1, 0, 0, 0, 60, 0, 4, 3]), Buffer.from("bad")]);
  const target = Buffer.concat([Buffer.from([1, 0x62, 0, 0, 16, 0, 1, 0, 0, 0, 60, 0, 4, 3]), Buffer.from("p=K")]);
  expect(parseTxtAnswer(Buffer.concat([head3, q, cname, other, target]), 0x1234).records).toEqual([["p=K"]]);
  // truncated: ask again over TCP; a string running past its record is refused
  const tc = Buffer.from(head);
  tc.writeUInt16BE(0x8380, 2);
  expect(parseTxtAnswer(Buffer.concat([tc, q]), 0x1234).truncated).toBe(true);
  const short = Buffer.concat([Buffer.from([0xc0, 12, 0, 16, 0, 1, 0, 0, 0, 60, 0, 3, 5]), Buffer.from("ab")]);
  expect(() => parseTxtAnswer(Buffer.concat([head, q, short]), 0x1234)).toThrow();
});

/** A stand-in mail CLI: `envelope list` prints the envelopes, `message read --raw <id>` the stored message. */
function mailbox(msgs: Record<string, { mid: string; raw: string; date?: string }>) {
  const calls: string[][] = [];
  const run: RunArgv = async (argv) => {
    calls.push(argv);
    if (argv[1] === "envelope")
      return {
        code: 0,
        stdout: Buffer.from(
          JSON.stringify(
            Object.entries(msgs).map(([id, m]) => ({
              id,
              "message-id": m.mid,
              date: m.date ?? "2026-12-16T10:00:00Z",
            })),
          ),
        ),
      };
    const m = msgs[argv.at(-1) ?? ""];
    return m ? { code: 0, stdout: Buffer.from(m.raw) } : { code: 1, stdout: new Uint8Array() };
  };
  return { run, calls };
}
const cli: MailboxCli = { program: ["mailcli"], account: "team", folder: "INBOX" };

describe("mailbox lookup (a mail policy's replyLookup)", () => {
  test("the sender of exactly one vouched message, read without changing flags", async () => {
    const box = mailbox({ "7": { mid: "m1@mail.acme.test", raw: signed() } });
    expect(await lookup(cli, "<m1@mail.acme.test>", { run: box.run, resolve })).toEqual({
      from: "jane@mail.acme.test",
      why: "dkim pass, aligned",
    });
    expect(box.calls).toEqual([
      ["mailcli", "envelope", "list", "-a", "team", "-m", "INBOX", "-s", "200", "--json"],
      ["mailcli", "message", "read", "--raw", "-a", "team", "-m", "INBOX", "7"],
    ]);
  });

  test("unknown, duplicate, mismatched or unvouched ids give no address", async () => {
    const two = mailbox({
      "1": { mid: "m1@mail.acme.test", raw: signed() },
      "2": { mid: "m1@mail.acme.test", raw: signed() },
    });
    expect((await lookup(cli, "m1@mail.acme.test", { run: two.run, resolve })).why).toBe(
      "several messages with this id",
    );
    const none = mailbox({});
    expect((await lookup(cli, "m1@mail.acme.test", { run: none.run, resolve })).from).toBeNull();
    // listed under one id, the stored message carries another
    const swap = mailbox({ "3": { mid: "m9@mail.acme.test", raw: signed() } });
    expect((await lookup(cli, "m9@mail.acme.test", { run: swap.run, resolve })).why).toBe("message id differs on read");
    const list = mailbox({ "4": { mid: "m1@mail.acme.test", raw: signed({ extra: ["List-Id: <l.acme.test>"] }) } });
    expect(await lookup(cli, "m1@mail.acme.test", { run: list.run, resolve })).toEqual({
      from: null,
      why: "list mail",
    });
    expect((await lookup(cli, "a b@c", { run: list.run, resolve })).why).toBe("not a message id");
  });
});

describe("mailbox list (prefetch)", () => {
  const qp =
    "From: =?UTF-8?B?SsO8cmdlbg==?= <j@dir.example>\r\nSubject: =?UTF-8?Q?Listing_approved_=E2=9C=93?=\r\n" +
    'Message-ID: <q1@dir.example>\r\nContent-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n' +
    "Caf=C3=A9 listed=\r\n now.\r\n\x07bell\r\n";
  const html =
    'From: news@other.example\r\nSubject: Weekly\r\nMessage-ID: <h1@other.example>\r\nContent-Type: multipart/alternative; boundary="B"\r\n\r\n' +
    "--B\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" +
    `${Buffer.from("<p>Hi&amp;bye</p><script>x()</script>").toString("base64")}\r\n--B--\r\n`;
  test("domain OR subject match, own domains and handled ids skipped, text decoded", async () => {
    const box = mailbox({
      "1": { mid: "q1@dir.example", raw: qp },
      "2": { mid: "h1@other.example", raw: html },
      "3": { mid: "m1@mail.acme.test", raw: signed() },
      "4": {
        mid: "o1@ours.test",
        raw: "From: a@ours.test\r\nSubject: listing\r\nMessage-ID: <o1@ours.test>\r\n\r\nx\r\n",
      },
      "5": { mid: "old@dir.example", raw: qp, date: "2026-01-01T00:00:00Z" },
    });
    const rows = await listMessages(
      cli,
      {
        since: "2026-12-01",
        domains: ["dir.example"],
        subject: /listing/i,
        own: ["ours.test"],
        skip: new Set(["x@y"]),
      },
      { run: box.run, resolve },
    );
    expect(rows.map((r) => r.messageId)).toEqual(["q1@dir.example", "m1@mail.acme.test"]);
    expect(rows[0]).toMatchObject({ from: "j@dir.example", subject: "Listing approved ✓", replyable: false });
    expect(rows[0]?.text).toBe("Café listed now.\nbell");
    expect(rows[1]).toMatchObject({ replyable: true, why: "dkim pass, aligned" });
    const all = await listMessages(cli, { skip: new Set(["q1@dir.example"]), maxChars: 5 }, { run: box.run, resolve });
    expect(all.find((r) => r.messageId === "h1@other.example")?.text).toBe("Hi&by [cut]");
    expect(all.some((r) => r.messageId === "q1@dir.example")).toBe(false);
    expect(messageText(parseMessage(html))).toBe("Hi&bye");
    // an address entry matches that sender only (a free-mail contact never lets the whole domain in)
    const byAddr = await listMessages(
      cli,
      { since: "2026-12-01", domains: ["j+x@dir.example"] },
      { run: box.run, resolve },
    );
    expect(byAddr.map((r) => r.messageId)).toEqual(["q1@dir.example"]);
    const other = await listMessages(cli, { domains: ["k@dir.example"] }, { run: box.run, resolve });
    expect(other).toEqual([]);
    expect(decodeWords("=?utf-8?q?a_b?= =?utf-8?q?c?=")).toBe("a bc");
    // review fixes: delimiters only as whole lines, headerless parts, attachments skipped, entities decoded once
    const mixed =
      'Content-Type: multipart/mixed; boundary="B"\r\n\r\npreamble\r\n--B\r\n\r\nSee A--B for details\r\n' +
      "--B\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=x.txt\r\n\r\nATTACHED\r\n--B--\r\n";
    expect(messageText(parseMessage(mixed))).toBe("See A--B for details");
    const html2 =
      'Content-Type: multipart/mixed; boundary="B"\r\n\r\n--B\r\nContent-Type: text/html\r\n\r\n<p>a &amp;lt; b</p>\r\n' +
      "--B\r\nContent-Type: text/plain\r\nContent-Disposition: attachment\r\n\r\nATTACHED\r\n--B--\r\n";
    expect(messageText(parseMessage(html2))).toBe("a &lt; b");
  });
});
