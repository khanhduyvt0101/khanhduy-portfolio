// The operator's mailbox for typed mail effects (standard `security.md` rule 21): which inbox message a boxed run may
// answer, and what it may read of the inbox. A reply's recipient is the From address of ONE message in the operator's
// inbox, and only when that message is authenticated mail from that sender: a DKIM signature that verifies against the
// signer's published key and whose domain is the From domain's organisation (an aligned DKIM pass is a DMARC pass) and
// no list, bulk or auto-submitted mail. Headers a sender writes (Authentication-Results, X-DKIM ...) are never trusted:
// the signature is checked here, against DNS. Nothing here calls a model or takes a recipient from the session.

import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { siteOf } from "./effect-tools.ts";

/** TXT records of a name: one array of character-strings per record. */
export type ResolveTxt = (name: string) => Promise<string[][]>;

// ---------------------------------------------------------------------------------------------------------- DNS TXT
// A small TXT lookup against the system resolver: the runtime's own resolveTxt returns each character-string of a
// record as a record of its own, so a DKIM key published as two strings (any 2048-bit key) cannot be put together.

function txtQuery(name: string, id: number): Buffer {
  const q = Buffer.concat([wireName(name), Buffer.from([0, 16, 0, 1])]); // QTYPE TXT, QCLASS IN
  const head = Buffer.alloc(12);
  head.writeUInt16BE(id, 0);
  head.writeUInt16BE(0x0100, 2); // recursion desired
  head.writeUInt16BE(1, 4); // one question
  head.writeUInt16BE(1, 10); // one additional: EDNS0 OPT, 4096-byte UDP answers
  return Buffer.concat([head, q, Buffer.from([0, 0, 41, 0x10, 0, 0, 0, 0, 0, 0, 0])]);
}

/** A host-style DNS name on the wire (RFC 1035 3.1): labels of 1-63 octets, 255 octets in all. */
export function wireName(name: string): Buffer {
  const labels = name.replace(/\.$/, "").split(".");
  const parts = labels.map((l) => {
    if (!/^[A-Za-z0-9_-]{1,63}$/.test(l)) throw new Error("bad DNS label");
    return Buffer.concat([Buffer.from([l.length]), Buffer.from(l, "ascii")]);
  });
  const out = Buffer.concat([...parts, Buffer.from([0])]);
  if (out.length > 255) throw new Error("long DNS name");
  return out;
}

/** A name in a DNS message (compression pointers followed backwards only): lower-case text and the offset after it. */
function readName(b: Buffer, pos: number): { name: string; next: number } {
  const labels: string[] = [];
  let next: number | undefined;
  let limit = pos;
  let size = 1;
  for (;;) {
    if (pos >= b.length) throw new Error("short DNS answer");
    const n = b.readUInt8(pos++);
    if (n === 0) return { name: labels.join("."), next: next ?? pos };
    if ((n & 0xc0) === 0xc0) {
      if (pos >= b.length) throw new Error("short DNS answer");
      const target = ((n & 0x3f) << 8) | b.readUInt8(pos++);
      if (target >= limit) throw new Error("bad DNS pointer");
      next ??= pos;
      pos = limit = target;
      continue;
    }
    size += n + 1;
    if (n > 63 || size > 255 || pos + n > b.length) throw new Error("bad DNS name");
    labels.push(b.toString("latin1", pos, pos + n).toLowerCase());
    pos += n;
  }
}

/** The character-strings of one TXT record, each entirely inside its RDATA (RFC 1035 3.3.14). */
function txtStrings(b: Buffer, start: number, rdlen: number): string[] {
  const end = start + rdlen;
  if (!rdlen || end > b.length) throw new Error("bad TXT length");
  const strings: string[] = [];
  for (let p = start; p < end; ) {
    const n = b.readUInt8(p++);
    if (p + n > end) throw new Error("short TXT string");
    strings.push(b.toString("latin1", p, p + n));
    p += n;
  }
  return strings;
}

/**
 * The TXT records (class IN) of the asked name or, through CNAMEs in the same answer, of its alias target; a truncated
 * answer only says so (the caller asks again over TCP). Throws on an error code or a bad packet.
 */
export function parseTxtAnswer(b: Buffer, id: number): { truncated: boolean; records: string[][] } {
  if (b.length < 12 || b.readUInt16BE(0) !== id) throw new Error("DNS answer for another query");
  const flags = b.readUInt16BE(2);
  if (flags & 0x0200) return { truncated: true, records: [] };
  const rcode = flags & 0xf;
  if (rcode === 3) return { truncated: false, records: [] };
  if (rcode !== 0) throw new Error(`DNS error ${rcode}`);
  if (b.readUInt16BE(4) !== 1) throw new Error("expected one question");
  const q = readName(b, 12);
  let o = q.next + 4;
  const aliases = new Map<string, string>();
  const byName = new Map<string, string[][]>();
  for (let i = b.readUInt16BE(6); i > 0; i--) {
    const owner = readName(b, o);
    o = owner.next;
    if (o + 10 > b.length) throw new Error("short DNS answer");
    const type = b.readUInt16BE(o);
    const cls = b.readUInt16BE(o + 2);
    const rdlen = b.readUInt16BE(o + 8);
    const start = o + 10;
    o = start + rdlen;
    if (o > b.length) throw new Error("short DNS answer");
    if (cls !== 1) continue;
    if (type === 5) aliases.set(owner.name, readName(b, start).name);
    else if (type === 16) byName.set(owner.name, [...(byName.get(owner.name) ?? []), txtStrings(b, start, rdlen)]);
  }
  let name = q.name;
  for (let hops = 0; aliases.has(name); hops++) {
    if (hops > 8) throw new Error("CNAME loop");
    name = aliases.get(name) as string;
  }
  return { truncated: false, records: byName.get(name) ?? [] };
}

function nameserver(): string {
  try {
    const m = /^nameserver\s+([0-9.]+)\s*$/m.exec(readFileSync("/etc/resolv.conf", "utf8"));
    if (m?.[1]) return m[1];
  } catch {
    // no resolv.conf: the local stub
  }
  return "127.0.0.53";
}

export const resolveTxt: ResolveTxt = async (name) => {
  const server = nameserver();
  const id = randomBytes(2).readUInt16BE(0);
  const query = txtQuery(name, id);
  const udp = await new Promise<Buffer>((ok, fail) => {
    const s = createSocket("udp4");
    const t = setTimeout(() => {
      s.close();
      fail(new Error("DNS timeout"));
    }, 5000);
    s.on("message", (m) => {
      clearTimeout(t);
      s.close();
      ok(m);
    });
    s.on("error", (e) => {
      clearTimeout(t);
      s.close();
      fail(e);
    });
    s.send(query, 53, server);
  });
  const first = parseTxtAnswer(udp, id);
  if (!first.truncated) return first.records;
  // too long for UDP: the same query over TCP (two-byte length prefix)
  const tcp = await new Promise<Buffer>((ok, fail) => {
    const chunks: Buffer[] = [];
    const s = connect(53, server);
    const t = setTimeout(() => {
      s.destroy();
      fail(new Error("DNS timeout"));
    }, 5000);
    s.on("connect", () => {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(query.length);
      s.write(Buffer.concat([len, query]));
    });
    s.on("data", (d) => {
      chunks.push(Buffer.from(d));
      const got = Buffer.concat(chunks);
      if (got.length >= 2 && got.length >= 2 + got.readUInt16BE(0)) {
        clearTimeout(t);
        s.destroy();
        ok(got.subarray(2, 2 + got.readUInt16BE(0)));
      }
    });
    s.on("error", (e) => {
      clearTimeout(t);
      fail(e);
    });
  });
  const answer = parseTxtAnswer(tcp, id);
  if (answer.truncated) throw new Error("truncated DNS answer over TCP");
  return answer.records;
};

export interface Header {
  /** lower-case field name */
  name: string;
  /** the whole field as received, folding kept, no trailing CRLF */
  raw: string;
  /** the value, unfolded */
  value: string;
}

export interface Parsed {
  headers: Header[];
  /** the body as received (CRLF line ends) */
  body: string;
}

/** Only SP and HTAB are white space in mail (RFC 6376 3.4.2); `.trim()` would also eat bytes such as 0xa0. */
const trimWsp = (s: string) => s.replace(/^[ \t]+|[ \t]+$/g, "");
const unfold = (s: string) => s.replace(/\r\n(?=[ \t])/g, "");

/**
 * One RFC 5322 message, read as bytes (latin1: one char per byte, so a signature checks the bytes as sent). Bare LF line
 * ends become CRLF (mail tools store either; signers sign CRLF).
 */
export function parseMessage(raw: Uint8Array | string): Parsed {
  const text = (typeof raw === "string" ? raw : Buffer.from(raw).toString("latin1")).replace(/\r?\n/g, "\r\n");
  // an empty header section (a MIME part with no headers) starts with the blank line itself
  const cut = text.startsWith("\r\n") ? -2 : text.indexOf("\r\n\r\n");
  const head = cut === -2 ? "" : cut < 0 ? text : text.slice(0, cut + 2);
  const body = cut === -2 ? text.slice(2) : cut < 0 ? "" : text.slice(cut + 4);
  const headers: Header[] = [];
  for (const line of head.split("\r\n")) {
    if (!line) continue;
    const last = headers.at(-1);
    if (/^[ \t]/.test(line) && last) {
      last.raw += `\r\n${line}`;
      continue;
    }
    const i = line.indexOf(":");
    if (i <= 0) continue;
    headers.push({ name: trimWsp(line.slice(0, i)).toLowerCase(), raw: line, value: "" });
  }
  for (const h of headers) h.value = trimWsp(unfold(h.raw.slice(h.raw.indexOf(":") + 1)));
  return { headers, body };
}

const all = (m: Parsed, name: string) => m.headers.filter((h) => h.name === name);
export const header = (m: Parsed, name: string) => all(m, name)[0]?.value;

// ------------------------------------------------------------------------------------------------------------- DKIM

/** DKIM tag list (`k=v; k=v`); folding removed, internal white space kept (RFC 6376 3.2). */
export function tags(v: string): Map<string, string> | null {
  const out = new Map<string, string>();
  for (const part of v.split(";")) {
    if (!part.trim()) continue;
    const i = part.indexOf("=");
    if (i <= 0) return null;
    const k = trimWsp(unfold(part.slice(0, i)));
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(k) || out.has(k)) return null;
    // internal white space is kept (RFC 6376 3.2); base64 values are compacted where they are used
    out.set(k, trimWsp(unfold(part.slice(i + 1))));
  }
  return out;
}

const relaxedHeader = (raw: string) => {
  const i = raw.indexOf(":");
  const name = trimWsp(raw.slice(0, i)).toLowerCase();
  const value = trimWsp(unfold(raw.slice(i + 1)).replace(/[ \t]+/g, " "));
  return `${name}:${value}`;
};
const compact64 = (s = "") => s.replace(/[ \t\r\n]+/g, "");

export function canonBody(body: string, relaxed: boolean): string {
  let lines = body.split("\r\n");
  if (relaxed) lines = lines.map((l) => l.replace(/[ \t]+/g, " ").replace(/ $/, ""));
  while (lines.length && lines.at(-1) === "") lines.pop();
  if (!lines.length) return relaxed ? "" : "\r\n";
  return `${lines.join("\r\n")}\r\n`;
}

export interface DkimResult {
  domain: string;
  pass: boolean;
  why: string;
}

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
// DER prefix of an Ed25519 SubjectPublicKeyInfo (RFC 8410); the DNS record holds the raw 32-byte key (RFC 8463)
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

async function dkimKey(
  resolve: ResolveTxt,
  selector: string,
  domain: string,
  alg: "rsa" | "ed25519",
): Promise<KeyObject | string> {
  let rec: string[][];
  try {
    rec = await resolve(`${selector}._domainkey.${domain}`);
  } catch {
    return "no key record";
  }
  const keys = rec.map((r) => r.join("")).filter((r) => /(^|;)\s*p\s*=/.test(r));
  if (keys.length !== 1) return keys.length ? "several key records" : "no key record";
  const t = tags(keys[0] as string);
  if (!t) return "bad key record";
  if ((t.get("v") ?? "DKIM1") !== "DKIM1") return "bad key record version";
  if ((t.get("k") ?? "rsa") !== alg) return "key type differs";
  const p = compact64(t.get("p"));
  if (!p) return "key revoked";
  if (!B64.test(p)) return "bad key";
  const der = Buffer.from(p, "base64");
  try {
    if (alg === "ed25519") {
      if (der.length !== 32) return "bad key";
      return createPublicKey({ key: Buffer.concat([ED25519_SPKI, der]), format: "der", type: "spki" });
    }
    let k: KeyObject;
    try {
      k = createPublicKey({ key: der, format: "der", type: "spki" });
    } catch {
      // RFC 6376 3.6.1 names RSAPublicKey (PKCS#1); most records carry SubjectPublicKeyInfo: both are read
      k = createPublicKey({ key: der, format: "der", type: "pkcs1" });
    }
    if (k.asymmetricKeyType !== "rsa") return "bad key";
    if ((k.asymmetricKeyDetails?.modulusLength ?? 0) < 1024) return "rsa key under 1024 bits";
    return k;
  } catch {
    return "bad key";
  }
}

/** Every DKIM-Signature of the message, checked (RFC 6376; rsa-sha256 and ed25519-sha256; `l=` refused). */
export async function dkimVerify(m: Parsed, resolve: ResolveTxt): Promise<DkimResult[]> {
  const out: DkimResult[] = [];
  // at most 5 signatures are checked (each costs a DNS lookup); providers add one or two
  for (const sig of all(m, "dkim-signature").slice(0, 5)) {
    const t = tags(sig.value);
    const domain = (t?.get("d") ?? "").toLowerCase();
    const no = (why: string) => out.push({ domain, pass: false, why });
    if (!t || t.get("v") !== "1") {
      no("bad signature tags");
      continue;
    }
    const a = t.get("a");
    const alg = a === "rsa-sha256" ? "rsa" : a === "ed25519-sha256" ? "ed25519" : null;
    if (!alg) {
      no(`algorithm ${a ?? "(none)"} not accepted`);
      continue;
    }
    const s = t.get("s") ?? "";
    const bh = compact64(t.get("bh"));
    const b = compact64(t.get("b"));
    const signed = (t.get("h") ?? "")
      .split(":")
      .map((x) => trimWsp(unfold(x)).toLowerCase())
      .filter(Boolean);
    let nameOk = true;
    try {
      wireName(`${s}._domainkey.${domain}`);
    } catch {
      nameOk = false;
    }
    if (!/^[a-z0-9.-]{1,253}$/.test(domain) || !nameOk || !/^[A-Za-z0-9+/]{43}=?$/.test(bh) || !b || !B64.test(b)) {
      no("bad signature tags");
      continue;
    }
    // a length limit lets anyone append text below the signed part
    if (t.has("l")) {
      no("body length limit (l=) not accepted");
      continue;
    }
    if (!signed.includes("from")) {
      no("From is not signed");
      continue;
    }
    const auid = t.get("i");
    if (auid && !(auid.toLowerCase().endsWith(`@${domain}`) || auid.toLowerCase().endsWith(`.${domain}`))) {
      no("i= outside d=");
      continue;
    }
    // x= (expiry) is not checked: the lookup runs hours or days after delivery and senders set expiries of hours;
    // the key is fetched now, so a key the signer has revoked since fails anyway.
    const [hc = "simple", bc = "simple"] = (t.get("c") ?? "simple/simple").toLowerCase().split("/");
    if (!["simple", "relaxed"].includes(hc) || !["simple", "relaxed"].includes(bc)) {
      no("unknown canonicalization");
      continue;
    }
    const bodyHash = createHash("sha256")
      .update(Buffer.from(canonBody(m.body, bc === "relaxed"), "latin1"))
      .digest();
    if (!bodyHash.equals(Buffer.from(bh, "base64"))) {
      no("body hash differs (body changed)");
      continue;
    }
    // signed headers: each name takes the next instance from the bottom (RFC 6376 5.4.2); a missing one signs nothing
    // the signature being checked is never one of its own signed headers (RFC 6376 3.5 h=)
    const used = new Set<Header>([sig]);
    const lines: string[] = [];
    for (const name of signed) {
      const h = [...all(m, name)].reverse().find((x) => !used.has(x));
      if (!h) continue;
      used.add(h);
      lines.push(hc === "relaxed" ? relaxedHeader(h.raw) : h.raw);
    }
    // the signature field itself, its b= value emptied, no trailing CRLF
    // b= is found at a tag boundary of the field body (an extension value may hold `:b=`)
    const colon = sig.raw.indexOf(":") + 1;
    const self = sig.raw.slice(0, colon) + sig.raw.slice(colon).replace(/(^|;)([ \t\r\n]*b[ \t\r\n]*=)[^;]*/, "$1$2");
    lines.push(hc === "relaxed" ? relaxedHeader(self) : self);
    const data = Buffer.from(lines.join("\r\n"), "latin1");
    const key = await dkimKey(resolve, s, domain, alg);
    if (typeof key === "string") {
      no(key);
      continue;
    }
    let ok = false;
    try {
      ok =
        alg === "rsa"
          ? cryptoVerify("sha256", data, key, Buffer.from(b, "base64"))
          : cryptoVerify(null, createHash("sha256").update(data).digest(), key, Buffer.from(b, "base64"));
    } catch {
      ok = false;
    }
    out.push({ domain, pass: ok, why: ok ? "pass" : "signature does not verify" });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------------ vouch

const ADDR =
  /^[^\s@<>,;:"()[\]\\]{1,64}@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/i;

/** The one address of a From value (`Name <a@b>` or `a@b`); empty when it holds none or several. */
export function fromAddress(v: string): string {
  const found = v.match(/[^\s<>,;:"()[\]\\]+@[^\s<>,;:"()[\]\\]+/g) ?? [];
  const uniq = [...new Set(found.map((x) => x.toLowerCase()))];
  return uniq.length === 1 && ADDR.test(uniq[0] as string) ? (uniq[0] as string) : "";
}

export interface Vouch {
  ok: boolean;
  from: string;
  why: string;
}

/**
 * Whether a reply to this message may go to its From address: one From with one address, no list/bulk/auto mail, and
 * an aligned DKIM pass (DMARC). `why` says which check failed.
 */
export async function vouch(m: Parsed, resolve: ResolveTxt): Promise<Vouch> {
  const froms = all(m, "from");
  const from = froms.length === 1 ? fromAddress(froms[0]?.value ?? "") : "";
  const no = (why: string): Vouch => ({ ok: false, from, why });
  if (!from) return no("not exactly one From address");
  if (all(m, "list-id").length || all(m, "list-unsubscribe").length || all(m, "list-post").length)
    return no("list mail");
  const prec = (header(m, "precedence") ?? "").toLowerCase();
  if (/\b(bulk|list|junk)\b/.test(prec)) return no("bulk mail");
  const auto = all(m, "auto-submitted").map((h) => h.value.toLowerCase().split(";")[0]?.trim());
  if (auto.some((v) => v !== "no")) return no("auto-submitted mail");
  const fromSite = siteOf(from.slice(from.lastIndexOf("@") + 1));
  const results = await dkimVerify(m, resolve);
  if (results.some((r) => r.pass && siteOf(r.domain) === fromSite))
    return { ok: true, from, why: "dkim pass, aligned" };
  if (results.some((r) => r.pass)) return no("dkim pass only for another domain (not aligned with From)");
  return no(results.length ? `dkim: ${results.map((r) => r.why).join("; ")}` : "no DKIM signature");
}

// ------------------------------------------------------------------------------------------------------------- text

/** RFC 2047 encoded words of a header value, decoded (unknown charsets as UTF-8). */
export function decodeWords(v: string): string {
  return v
    .replace(/(=\?[^?]+\?[bBqQ]\?[^?]*\?=)\s+(?==\?)/g, "$1")
    .replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_m, cs: string, enc: string, data: string) => {
      const bytes =
        enc.toUpperCase() === "B"
          ? Buffer.from(data, "base64")
          : Buffer.from(
              data
                .replace(/_/g, " ")
                .replace(/=([0-9A-Fa-f]{2})/g, (_x, h: string) => String.fromCharCode(parseInt(h, 16))),
              "latin1",
            );
      return decode(bytes, cs);
    });
}

function decode(bytes: Uint8Array, charset: string): string {
  try {
    const label = charset.toLowerCase().replace(/^(us-)?ascii$/, "utf-8");
    return new TextDecoder(label as ConstructorParameters<typeof TextDecoder>[0], { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

const param = (v: string, name: string) =>
  new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]*))`, "i")
    .exec(v)
    ?.slice(1)
    .find((x) => x !== undefined);

function partText(m: Parsed, depth: number): { plain?: string; html?: string } {
  const ct = header(m, "content-type") ?? "text/plain";
  const type = (ct.split(";")[0] ?? "").trim().toLowerCase();
  if (type.startsWith("multipart/") && depth < 5) {
    const boundary = param(ct, "boundary");
    if (!boundary) return {};
    const out: { plain?: string; html?: string } = {};
    // delimiters are whole lines (RFC 2046 5.1.1): `--B` or `--B--`, optional trailing white space
    const esc = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const lines = new RegExp(`\r\n--${esc}(--)?[ \t]*(?=\r\n|$)`, "g");
    const text = `\r\n${m.body}`;
    const marks = [...text.matchAll(lines)];
    for (let k = 0; k < marks.length; k++) {
      const mark = marks[k] as RegExpMatchArray;
      if (mark[1]) break; // the closing delimiter
      const start = (mark.index ?? 0) + mark[0].length + 2;
      const end = marks[k + 1]?.index ?? text.length;
      const sub = partText(parseMessage(text.slice(start, Math.max(start, end))), depth + 1);
      out.plain ??= sub.plain;
      out.html ??= sub.html;
    }
    return out;
  }
  // an attachment is never the message's text
  if (/^\s*attachment\b/i.test(header(m, "content-disposition") ?? "")) return {};
  if (type !== "text/plain" && type !== "text/html") return {};
  const cte = (header(m, "content-transfer-encoding") ?? "").toLowerCase();
  const bytes =
    cte === "base64"
      ? Buffer.from(m.body.replace(/[^A-Za-z0-9+/=]/g, ""), "base64")
      : cte === "quoted-printable"
        ? Buffer.from(
            m.body
              .replace(/=\r\n/g, "")
              .replace(/=([0-9A-Fa-f]{2})/g, (_x, h: string) => String.fromCharCode(parseInt(h, 16))),
            "latin1",
          )
        : Buffer.from(m.body, "latin1");
  const text = decode(bytes, param(ct, "charset") ?? "utf-8");
  return type === "text/plain" ? { plain: text } : { html: text };
}

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };

/** C0 controls, DEL and the Unicode line/paragraph separators (never part of text a session reads as one line). */
const isControl = (ch: string) => {
  const c = ch.charCodeAt(0);
  return c < 32 || c === 127 || c === 0x2028 || c === 0x2029;
};

/** The readable text of a message: its text/plain part, else its HTML part without tags. One `\n` per line. */
export function messageText(m: Parsed): string {
  const t = partText(m, 0);
  const text =
    t.plain ??
    (t.html ?? "")
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6])>/gi, "\n")
      .replace(/<[^>]*>/g, "")
      // one pass: `&amp;lt;` stays `&lt;`
      .replace(/&(nbsp|amp|lt|gt|quot|#39);/g, (_x, e: string) => ENTITIES[e] ?? "");
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .split("")
    .filter((ch) => ch === "\n" || !isControl(ch))
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------------------------------------------------------------------------------------------------------- mailbox

/** A message id as compared everywhere: without angle brackets and surrounding white space. */
export const bareId = (id: string) => id.trim().replace(/^<|>$/g, "");

export interface Envelope {
  id: string;
  messageId: string;
  date: string;
}

/** How the tool reads the operator's mailbox: a mail CLI (`himalaya`-compatible) as argv, never through a shell. */
export interface MailboxCli {
  /** `[program, ...]`; the default is `himalaya` */
  program: string[];
  account?: string;
  folder: string;
}

const scope = (c: MailboxCli) => [...(c.account ? ["-a", c.account] : []), "-m", c.folder];

export function listArgv(c: MailboxCli, window: number): string[] {
  return [...c.program, "envelope", "list", ...scope(c), "-s", String(window), "--json"];
}
export function readArgv(c: MailboxCli, id: string): string[] {
  // a read never changes the message's flags (no --seen)
  return [...c.program, "message", "read", "--raw", ...scope(c), id];
}

/** The envelopes of a CLI's JSON listing (array, or `{envelopes: [...]}`); null when it is not one. */
export function envelopes(json: string): Envelope[] | null {
  let d: unknown;
  try {
    d = JSON.parse(json);
  } catch {
    return null;
  }
  const list = Array.isArray(d) ? d : (d as { envelopes?: unknown })?.envelopes;
  if (!Array.isArray(list)) return null;
  return list.flatMap((e) => {
    const r = e as Record<string, unknown>;
    const id = String(r.id ?? "");
    const mid = String(r["message-id"] ?? r.messageId ?? r.message_id ?? "");
    return /^[A-Za-z0-9._-]{1,40}$/.test(id) && mid ? [{ id, messageId: bareId(mid), date: String(r.date ?? "") }] : [];
  });
}

/** Runs one argv (no shell) and returns its exit code and stdout bytes. */
export type RunArgv = (argv: string[]) => Promise<{ code: number; stdout: Uint8Array }>;

export const runArgv: RunArgv = async (argv) => {
  const p = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const timer = setTimeout(() => p.kill(), 60_000);
  const stdout = new Uint8Array(await new Response(p.stdout).arrayBuffer());
  const code = await p.exited;
  clearTimeout(timer);
  return { code, stdout };
};

/**
 * The reply lookup of a mail policy (`replyLookup`): the From address of exactly one message of the folder's latest
 * `window` with this Message-ID, and only when `vouch` passes; else null with the reason.
 */
export async function lookup(
  cli: MailboxCli,
  messageId: string,
  o: { window?: number; run?: RunArgv; resolve?: ResolveTxt } = {},
): Promise<{ from: string | null; why: string }> {
  const run = o.run ?? runArgv;
  const want = bareId(messageId);
  if (!want || /[\s<>]/.test(want)) return { from: null, why: "not a message id" };
  const listed = await run(listArgv(cli, o.window ?? 200));
  const env = listed.code === 0 ? envelopes(Buffer.from(listed.stdout).toString("utf8")) : null;
  if (!env) return { from: null, why: "the mailbox cannot be listed" };
  const hits = env.filter((e) => e.messageId === want);
  if (hits.length !== 1) return { from: null, why: hits.length ? "several messages with this id" : "no such message" };
  const raw = await run(readArgv(cli, (hits[0] as Envelope).id));
  if (raw.code !== 0) return { from: null, why: "the message cannot be read" };
  const m = parseMessage(raw.stdout);
  // the stored message must carry the id it was listed under (a listing and a read of different messages refuse)
  if (bareId(header(m, "message-id") ?? "") !== want) return { from: null, why: "message id differs on read" };
  const v = await vouch(m, o.resolve ?? resolveTxt);
  return v.ok ? { from: v.from, why: v.why } : { from: null, why: v.why };
}

export interface ListFilter {
  /** messages dated on or after this day (YYYY-MM-DD) */
  since?: string;
  /** senders: an address matches itself (`+tags` folded), a domain itself and its subdomains */
  domains?: string[];
  /** a subject pattern (case-insensitive); a message is listed when its domain OR its subject matches */
  subject?: RegExp;
  /** From domains never listed (our own) */
  own?: string[];
  /** message ids already handled */
  skip?: Set<string>;
  /** at most this many messages, newest first (default 20) */
  limit?: number;
  /** characters of text per message (default 2000) */
  maxChars?: number;
}

export interface Listed {
  messageId: string;
  date: string;
  from: string;
  subject: string;
  /** a reply to it would pass the lookup (DMARC-aligned DKIM, no list/bulk/auto mail) */
  replyable: boolean;
  why: string;
  text: string;
}

const inDomain = (d: string, list: string[]) =>
  list.some((x) => !x.includes("@") && (d === x.toLowerCase() || d.endsWith(`.${x.toLowerCase()}`)));
/** An address or domain list entry matches the sender: `a@b` exactly (`+tag` folded), `b` as domain + subdomains. */
const senderIn = (from: string, list: string[]) => {
  const fold = (a: string) => a.toLowerCase().replace(/\+[^@]*@/, "@");
  return (
    list.some((x) => x.includes("@") && fold(x) === fold(from)) || inDomain(from.slice(from.lastIndexOf("@") + 1), list)
  );
};

/** What a boxed session gets to read of the folder (a job's `sandbox.prefetch`): matching messages, decoded text. */
export async function listMessages(
  cli: MailboxCli,
  f: ListFilter,
  o: { window?: number; run?: RunArgv; resolve?: ResolveTxt } = {},
): Promise<Listed[]> {
  const run = o.run ?? runArgv;
  const listed = await run(listArgv(cli, o.window ?? 200));
  const env = listed.code === 0 ? envelopes(Buffer.from(listed.stdout).toString("utf8")) : null;
  if (!env) throw new Error("the mailbox cannot be listed");
  const out: Listed[] = [];
  for (const e of env) {
    if (out.length >= (f.limit ?? 20)) break;
    if (f.since && e.date.slice(0, 10) < f.since) continue;
    if (f.skip?.has(e.messageId)) continue;
    const raw = await run(readArgv(cli, e.id));
    if (raw.code !== 0) continue;
    const m = parseMessage(raw.stdout);
    const fromValue = decodeWords(header(m, "from") ?? "");
    const from = fromAddress(fromValue);
    const domain = from.slice(from.lastIndexOf("@") + 1);
    if (!from || (f.own && inDomain(domain, f.own))) continue;
    const subject = decodeWords(header(m, "subject") ?? "")
      .split("")
      .map((ch) => (isControl(ch) ? " " : ch))
      .join("")
      .slice(0, 200);
    const byDomain = f.domains ? senderIn(from, f.domains) : false;
    const bySubject = f.subject ? f.subject.test(subject) : false;
    if ((f.domains || f.subject) && !byDomain && !bySubject) continue;
    const v = await vouch(m, o.resolve ?? resolveTxt);
    const text = messageText(m);
    const max = f.maxChars ?? 2000;
    out.push({
      messageId: e.messageId,
      date: e.date,
      from,
      subject,
      replyable: v.ok,
      why: v.why,
      text: text.length > max ? `${text.slice(0, max)} [cut]` : text,
    });
  }
  return out;
}
