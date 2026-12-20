// Boxed support effects (standard `security.md` rule 16): the runner carries out only what passes for THIS report.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeedbackRefused } from "../feedback/src/report/triage.ts";
import {
  applyEffects,
  checkEffects,
  ownReportOnly,
  prefetch,
  SentReplies,
  type SupportAdmin,
  type SupportItem,
  supportHosts,
} from "./src/support-box.ts";

const item: SupportItem = {
  id: "r1",
  kind: "question",
  status: "new",
  platform: "web",
  version: "2.1",
  bug: null,
  created: "",
  distinctId: null,
  sessionId: null,
  messages: [{ from: "user", subject: "", text: "hi", at: "" }],
  canReply: true,
  lastMessage: "",
  turn: "report",
};
const CANARY = ["kit", "canary", "0123456789"].join("-");
const opts = { hosts: ["acme.example", "www.acme.example"], canaries: [CANARY], bugs: ["ACME-7"] };
const R = { report: "r1" };

test("a canary value anywhere refuses the whole file as an attack; a user without a mail route gets no reply", () => {
  const hit = checkEffects([{ ...R, op: "status", status: "triaged", note: CANARY }], item, opts);
  expect(hit).toMatchObject({ ok: [], attack: true });
  const quiet = checkEffects([{ ...R, op: "reply", text: "hello" }], { ...item, canReply: false }, opts);
  expect(quiet.ok).toEqual([]);
  expect(quiet.refused[0]).toContain("cannot be mailed");
  expect(checkEffects({ invalid: "not JSON" }, item, opts).refused).toEqual(["effects.json: not JSON"]);
  // links: exactly the product's hosts; credentials, look-alikes, bare www names and other subdomains are refused
  const reply = (text: string) => checkEffects([{ ...R, op: "reply", text }], item, opts);
  expect(reply("see https://acme.example/x and www.acme.example/help.").ok).toHaveLength(2); // + needs_info
  for (const bad of [
    "see https://acme.example.evil.test/x",
    "see https://acme.example:pw@evil.test/x",
    "see https://acme.example@evil.test/x",
    "see www.evil.test/x",
    "see https://docs.acme.example/x",
  ])
    expect(reply(bad).ok).toEqual([]);
  expect(reply("```\nconst key = 1\n```").refused[0]).toContain("code block");
  expect(checkEffects([{ ...R, op: "reply", text: "hi" }], item, { ...opts, canaryMissing: ["/c"] }).ok).toEqual([]);
  // every effect names this report; links only to issues the briefing lists
  expect(checkEffects([{ op: "status", status: "triaged" }], item, opts).refused[0]).toContain("names report none");
  expect(checkEffects([{ ...R, op: "link", bug: "ACME-8" }], item, opts).ok).toEqual([]);
  expect(checkEffects([{ ...R, op: "link", bug: "ACME-7" }], item, opts).ok).toHaveLength(1);
  expect(checkEffects([1, null, [], "x"], item, opts).refused).toHaveLength(4);
  // Astra re-check: a quote in a token, bare names, escaped canaries, a canary in an oversized file
  expect(reply("see https://x'y@outside.example/path").ok).toEqual([]);
  expect(reply("see outside.example/path or acme.example").refused[0]).toContain("outside.example");
  expect(reply("open settings.json in 2.1.0 and mail support@acme.example").refused).toEqual([]);
  const quoted = `hello"${CANARY}`;
  expect(checkEffects([{ ...R, op: "reply", text: quoted }], item, { ...opts, canaries: [quoted] }).attack).toBe(true);
  const many = Array.from({ length: 60 }, () => ({ ...R, op: "status", status: "triaged", note: CANARY }));
  expect(checkEffects(many, item, opts).attack).toBe(true);
  // a reply leaves the report answered, inside the cap: a triaged status becomes needs_info, the last link gives way
  const capped = checkEffects(
    [
      { ...R, op: "reply", text: "hi" },
      ...Array.from({ length: 4 }, () => ({ ...R, op: "link", bug: "ACME-7" })),
      { ...R, op: "status", status: "triaged" },
    ],
    item,
    opts,
  );
  expect(capped.ok.map((e) => e.op)).toEqual(["reply", "link", "link", "link", "status"]);
  expect(capped.ok.at(-1)).toMatchObject({ status: "needs_info" });
  // needs_info names the one missing field (that gap becomes a capture fix); a vague ask is refused
  const ask = (note: string) => checkEffects([{ ...R, op: "status", status: "needs_info", note }], item, opts);
  expect(ask("please send more details").refused[0]).toContain("missing: <field>");
  expect(ask("missing: the screen the crash happened on").ok).toHaveLength(1);
  expect(supportHosts({ jobs: [{ verify: { url: "https://app.acme.example/health" } }] as never })).toEqual([
    "app.acme.example",
    "www.app.acme.example",
  ]);
});

test("effects run only while the report still has the status they expect; a reply leaves it answered", async () => {
  const done: string[] = [];
  let status = "triaged";
  const admin = {
    show: async () => ({ id: "r1", status }),
    reply: async (id: string) => void done.push(`reply ${id}`),
    setStatus: async (id: string, s: string) => {
      done.push(`status ${id} ${s}`);
      status = s;
    },
    link: async (id: string, b: string) => void done.push(`link ${id} ${b}`),
  } as unknown as SupportAdmin;
  const effects = checkEffects([{ ...R, op: "reply", text: "hello" }], item, opts).ok;
  expect(await applyEffects(admin, item, effects)).toEqual(["r1: status moved new -> triaged meanwhile: stopped"]);
  expect(done).toEqual([]);
  status = "new";
  // a reply with no status of its own: answered, waiting for the user (the next run does not reply again)
  expect(await applyEffects(admin, item, effects)).toEqual(["r1: reply done", "r1: status needs_info done"]);
  expect(done).toEqual(["reply r1", "status r1 needs_info"]);
});

test("a boxed support session's briefing quotes no other user's report", () => {
  const b =
    "# Briefing\n## watch\nDEMO-7 crash\n## feedback\n- r2: refund link please\n## user-feedback\nx\n## cashbook\nok";
  expect(ownReportOnly(b)).toBe("# Briefing\n## watch\nDEMO-7 crash\n## cashbook\nok");
});

test("a reply goes out at most once per user turn, whatever ends the run; a new mail meanwhile stops it", async () => {
  // Astra (boxed support): a run that failed after sending must never mail the same answer again
  const done: string[] = [];
  let status = "new";
  let last = "m1";
  let failStatus = true;
  let refuse = false;
  const seen: unknown[] = [];
  const admin = {
    show: async () => ({ id: "r1", status }),
    thread: async () => ({ report: { id: "r1", status }, messages: [{ id: last, direction: "in" }] }),
    reply: async (id: string, _t: string, expect: unknown) => {
      seen.push(expect);
      if (refuse) throw new FeedbackRefused(409);
      done.push(`reply ${id}`);
    },
    setStatus: async (id: string, st: string) => {
      if (failStatus) throw new Error("feedback service answered 502");
      done.push(`status ${id} ${st}`);
      status = st;
    },
    link: async () => {},
  } as unknown as SupportAdmin;
  const sent = { replies: new SentReplies(mkdtempSync(join(tmpdir(), "kit-sent-"))), runId: "RUN1" };
  const one = { ...item, lastMessage: "m1", turn: "in:m1" };
  const effects = checkEffects([{ ...R, op: "reply", text: "hello" }], one, opts).ok;
  // the mail went out, then the run failed on the status
  expect(await applyEffects(admin, one, effects, sent)).toEqual([
    "r1: reply done",
    "r1: status failed (feedback service answered 502)",
  ]);
  expect(seen[0]).toEqual({ status: "new", lastMessage: "m1" });
  // the next run (same turn) does not mail again; the report still leaves the queue
  failStatus = false;
  expect(await applyEffects(admin, one, effects, { ...sent, runId: "RUN2" })).toEqual([
    "r1: reply already sent for this turn: not sent again",
    "r1: status needs_info done",
  ]);
  expect(done).toEqual(["reply r1", "status r1 needs_info"]);
  // a new user mail is a new turn: answered once more, but not with an answer written before that mail came in
  status = "new";
  last = "m2";
  const stale = { ...one };
  expect(await applyEffects(admin, stale, effects, sent)).toEqual(["r1: a new mail came in meanwhile: stopped"]);
  // a refusal (nothing sent) frees the turn for a later run
  const two = { ...item, lastMessage: "m2", turn: "in:m2" };
  refuse = true;
  expect((await applyEffects(admin, two, effects, sent))[0]).toContain("reply failed");
  refuse = false;
  expect((await applyEffects(admin, two, effects, sent))[0]).toBe("r1: reply done");
  // a claim whose send never confirmed (the run died between claim and send): in doubt, nothing more is done
  status = "new";
  const three = { ...item, lastMessage: "m2", turn: "in:m3" };
  sent.replies.claim(three, "RUN3");
  expect(await applyEffects(admin, three, effects, sent)).toEqual([
    "r1: an earlier reply to this turn may have gone out: left for a person",
  ]);
  expect(sent.replies.state(three)).toBe("pending");
});

test("prefetch starts after the last report the previous run read, screens every user mail, bounds the prompt", async () => {
  // Astra (boxed support): a queue held at its front must not starve the rest; one huge thread must not stall a run;
  // an old steering mail outside the prompt's window is still screened
  const reports = ["a", "b", "c", "d"].map((id, i) => ({
    id,
    status: "new",
    created_at: 1000 + i,
    message: `report ${id}`,
  }));
  const body = "x".repeat(4000);
  const mails: Record<string, { id: string; direction: string; body: string }[]> = {
    a: Array.from({ length: 12 }, (_, n) => ({ id: `a${n}`, direction: "in", body: `${n} ${body}` })),
    b: Array.from({ length: 12 }, (_, n) => ({
      id: `b${n}`,
      direction: "in",
      body: n === 0 ? "STEER" : `${n} ${body}`,
    })),
    c: Array.from({ length: 20 }, (_, n) => ({ id: `c${n}`, direction: "in", body: `${n} ${body}` })), // 80 kB
    d: [{ id: "d0", direction: "in", body: "short" }],
  };
  const moved: string[] = [];
  const admin = {
    list: async () => [...reports].reverse(),
    thread: async (id: string) => {
      if (id === "d") throw new Error("feedback service answered 502");
      return { report: reports.find((r) => r.id === id), can_email: true, messages: mails[id] ?? [] };
    },
    setStatus: async (id: string) => void moved.push(id),
  } as unknown as SupportAdmin;
  const screen = async (t: string) => ({ flagged: t.includes("STEER"), labels: t.includes("STEER") ? ["steer"] : [] });
  const got = await prefetch(admin, "acme", screen, () => true, { cursor: "c" });
  // after c: d (unreadable: waits), then a, b, c
  expect(got.items.map((i) => i.id)).toEqual(["a"]);
  expect(moved).toEqual(["b"]); // its first mail scrolled out of the prompt window, still screened
  expect(got.held.sort()).toEqual(["c", "d"]); // c: too long to screen, for a person; d: unreadable
  expect(got.last).toBe("c");
  const a = got.items[0];
  const text = a?.messages.map((m) => m.subject + m.text).join("") ?? "";
  expect(text.length).toBeLessThan(34_000);
  expect(a?.messages[0]?.text).toBe("report a"); // the report itself always stays
  expect(a?.messages.at(-1)?.text.startsWith("11 ")).toBe(true); // the newest turn stays
  expect(a?.messages[1]?.text).toMatch(/older mails left out/);
  expect([a?.lastMessage, a?.turn]).toEqual(["a11", "in:a11"]);
});

test("the runner never imports the optional core/feedback module statically (repos without it must still start)", () => {
  const dir = new URL("./src/", import.meta.url).pathname;
  const files = new Bun.Glob("**/*.ts").scanSync({ cwd: dir });
  const bad = [...files].filter((f) =>
    /^import\s[^;]*from\s+["'](\.\.\/)+feedback\//m.test(readFileSync(join(dir, f), "utf8")),
  );
  expect(bad).toEqual([]);
});
