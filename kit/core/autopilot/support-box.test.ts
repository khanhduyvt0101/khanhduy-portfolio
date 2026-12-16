// Boxed support effects (standard `security.md` rule 16): the runner carries out only what passes for THIS report.
import { expect, test } from "bun:test";
import {
  applyEffects,
  checkEffects,
  ownReportOnly,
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
