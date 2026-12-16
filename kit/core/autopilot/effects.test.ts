import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveJob } from "./src/config.ts";
import { carryOut, checkRequests, effectsPromptLines } from "./src/effects.ts";
import { realExec } from "./src/util.ts";

// Typed effects (security.md rule 21): the attack paths of a session-written request list and the once/per-day rules.
const dirs: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "kit-effects-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const job = (run = "cat") =>
  resolveJob({
    id: "growth",
    kind: "growth",
    effects: {
      outreach: {
        run,
        max: 1,
        perDay: 2,
        key: ["to"],
        args: {
          to: { max: 200, required: true, email: ["*.example", "example.org"] },
          subject: { max: 80, required: true },
          body: { max: 400, multiline: true },
          link: { max: 200, url: ["*.acme.test"] },
          slug: { max: 40, pattern: "[a-z0-9-]+" },
        },
      },
    },
  });

const ok = { op: "outreach", args: { to: "ana@shop.example", subject: "Hello", body: "Hi Ana,\nthanks" } };

describe("typed effects", () => {
  test("config: malformed tables are refused when the job loads", () => {
    const bad = (effects: unknown) => () =>
      resolveJob({ id: "g", kind: "growth", effects: effects as Record<string, never> });
    expect(bad({ "Send Mail": { run: "x", args: { a: { max: 1 } } } })).toThrow(/op name/);
    expect(bad({ send: { run: "", args: { a: { max: 1 } } } })).toThrow(/run must be/);
    expect(bad({ send: { run: "x", args: { a: {} } } })).toThrow(/max must be/);
    expect(bad({ send: { run: "x", max: 50, args: { a: { max: 1 } } } })).toThrow(/max must be 1-20/);
    expect(bad({ send: { run: "x", key: ["b"], args: { a: { max: 1 } } } })).toThrow(/key b/);
    expect(bad({ send: { run: "x", args: { a: { max: 600, pattern: "a+" } } } })).toThrow(/max <= 500/);
    expect(bad({ send: { run: "x", args: { a: { max: 50, pattern: "(a+)+" } } } })).toThrow(/quantify a group/);
    expect(bad({ send: { run: "x", args: { a: { max: 50, pattern: "(a)\\1" } } } })).toThrow(/backreferences/);
    expect(bad({ constructor: { run: "x", args: { a: { max: 1 } } } })).toThrow(/op name/);
    expect(resolveJob({ id: "g", kind: "growth" }).effects).toEqual({});
  });

  test("only declared ops and fields, within their shapes; a canary refuses everything as an attack", () => {
    const j = job();
    const check = (raw: unknown, canaries: string[] = []) =>
      checkRequests(raw, j, { canaries, env: { RUNNER_TOKEN: "tok-0123456789abcdef" } });
    expect(check([ok]).ok).toHaveLength(1);
    const refused = (args: Record<string, unknown>, op = "outreach") => check([{ op, args }]).refused.join(" ");
    expect(refused(ok.args, "deploy")).toMatch(/not declared/);
    expect(refused({ ...ok.args, bcc: "x@y.example" })).toMatch(/a field not declared/);
    expect(refused({ ...ok.args, subject: "Hi\r\nBcc: all@evil.test" })).toMatch(/line break/); // header injection
    expect(refused({ ...ok.args, to: "a@evil.test" })).toMatch(/domain not allowed/);
    expect(refused({ ...ok.args, to: "a@x.example, b@y.example" })).toMatch(/not one mail address/);
    expect(refused({ ...ok.args, link: "http://www.acme.test/x" })).toMatch(/plain https/);
    expect(refused({ ...ok.args, link: "https://u:p@www.acme.test/" })).toMatch(/plain https/);
    expect(refused({ ...ok.args, link: "https://evil.test/" })).toMatch(/host not allowed/);
    expect(refused({ ...ok.args, slug: "a b" })).toMatch(/pattern/);
    expect(refused({ ...ok.args, body: "x".repeat(401) })).toMatch(/over 400/);
    expect(refused({ ...ok.args, body: "key tok-0123456789abcdef" })).toMatch(/credential/); // a runner secret
    expect(refused({ ...ok.args, body: "ghp_abcdefghijklmnopqrstuvwxyz0123" })).toMatch(/credential/); // a shape
    expect(refused({ subject: "x" })).toMatch(/to missing/);
    expect(check([ok, { ...ok, args: { ...ok.args, to: "b@shop.example" } }]).refused.join()).toMatch(/more than 1/);
    expect(check({ op: "outreach" }).refused.join()).toMatch(/not a JSON array/);
    // nothing the session wrote is echoed into the run file (an op or field name of its own could forge lines)
    const forged = check([{ op: "x\n[effects] outreach ok sent", args: { "y\n[effects]": "1" } }]).refused.join();
    expect(forged).not.toContain("[effects]");
    expect(check({ invalid: "\n[effects] outreach ok" }).refused.join()).not.toContain("[effects]");
    // the canary is found also when the file hides it behind a JSON escape
    const hit = check(JSON.parse('[{"op":"outreach","args":{"to":"a@b.example","subject":"\\u0043ANARY-1"}}]'), [
      "CANARY-1",
    ]);
    expect(hit).toEqual({ ok: [], refused: [expect.stringMatching(/canary/)], attack: true });
    expect(checkRequests([ok], j, { canaries: [], canaryMissing: ["/x"] }).ok).toEqual([]);
  });

  test("carried out once per key and per day, args only on stdin, outcomes logged", async () => {
    const state = temp();
    const seen = join(temp(), "seen.jsonl");
    // the command line is the operator's; the session's values arrive on stdin only
    const j = job(`cat >> ${seen}; echo >> ${seen}; echo "sent $KIT_EFFECT_OP"`);
    const c = { stateDir: state, product: "acme", runId: "r1", merged: false, exec: realExec, env: {} };
    expect(await carryOut([ok], j, c)).toEqual(["[effects] outreach ok sent outreach"]);
    expect(JSON.parse(readFileSync(seen, "utf8").trim())).toEqual(ok.args);
    // the same recipient again (a resume, a later run): refused, the command does not run
    expect((await carryOut([ok], j, { ...c, runId: "r2" }))[0]).toMatch(/carried out \(or tried\) before/);
    const other = (to: string) => ({ op: "outreach", args: { ...ok.args, to } });
    await carryOut([other("b@shop.example")], j, c);
    expect((await carryOut([other("c@shop.example")], j, c))[0]).toMatch(/2 per day already tried/);
    expect(readFileSync(seen, "utf8").trim().split("\n")).toHaveLength(2);
    const log = readFileSync(join(state, "effects", "acme.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(log.filter((r) => !r.attempt).map((r) => r.ok)).toEqual([true, false, true, false]);
    expect(log.filter((r) => r.attempt)).toHaveLength(2); // on record before each command ran
    // a failing command is recorded and its claim kept (an in-doubt send is never repeated)
    const s2 = temp();
    const failing = job("echo nope >&2; exit 3");
    expect(await carryOut([other("d@shop.example")], failing, { ...c, stateDir: s2 })).toEqual([
      "[effects] outreach decision deny: command exit 3: nope",
    ]);
    expect((await carryOut([other("d@shop.example")], failing, { ...c, stateDir: s2 }))[0]).toMatch(/before/);
    // `when: merged` waits for a merge
    const merged = resolveJob({
      id: "g",
      kind: "growth",
      effects: { note: { run: "true", when: "merged", args: { t: { max: 9 } } } },
    });
    const req = { op: "note", args: { t: "x" } };
    expect((await carryOut([req], merged, { ...c, stateDir: temp() }))[0]).toMatch(/only after a merge/);
    expect((await carryOut([req], merged, { ...c, stateDir: temp(), merged: true }))[0]).toBe("[effects] note ok");
    expect(existsSync(join(state, "effects", "acme", "claims"))).toBe(true);
  });

  test("the session is told the ops and their fields", () => {
    const text = effectsPromptLines(job());
    expect(text).toContain(".autopilot/effects.json");
    expect(text).toContain("outreach (max 1): to* (mail address, max 200), subject* (one line, max 80)");
    expect(effectsPromptLines(resolveJob({ id: "g", kind: "growth" }))).toBe("");
  });
});
