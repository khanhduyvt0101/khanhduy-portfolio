// The runner reads one JSON object from `kit ... --json` stdout (note 0.2.0-gate-offload-json): progress or
// build-queue lines around it never break the call, and a gate that exits 0 without the object is still a pass.
import { describe, expect, test } from "bun:test";
import { gate, kit, lastJson } from "./src/kit.ts";
import type { Exec, Settings } from "./src/types.ts";

const s = { kitCommand: "kit" } as Settings;
const fake =
  (stdout: string, code = 0, stderr = ""): Exec =>
  async () => ({ code, stdout, stderr });
const OK = JSON.stringify({ status: "ok", reason: "", data: { gate: "full", ok: true }, next: [] });

describe("lastJson", () => {
  test("the last object line with a status wins over chatter and earlier objects", () => {
    const raw = ["queue progress", '{"status":"error","reason":"old"}', "kit gate full: posted", OK, "done"].join("\n");
    expect(lastJson(raw)).toMatchObject({ status: "ok", data: { gate: "full" } });
  });
  test("a pretty-printed object (older CLI) still parses; nothing parses -> null", () => {
    expect(lastJson(`note\n${JSON.stringify({ status: "ok", data: { a: 1 } }, null, 2)}`)).toMatchObject({
      status: "ok",
      data: { a: 1 },
    });
    expect(lastJson("kit gate full: reusing the offloaded pass of this exact tree")).toBeNull();
    expect(lastJson("")).toBeNull();
  });
});

describe("gate() build-queue class", () => {
  const seen = (): [Exec, Record<string, string>[]] => {
    const envs: Record<string, string>[] = [];
    return [async (_c, o = {}) => (envs.push(o.env ?? {}), { code: 0, stdout: OK, stderr: "" }), envs];
  };
  test("a change's fast/full gate is normal, the deploy gate (release qualify) urgent; the caller's env wins", async () => {
    const [exec, envs] = seen();
    await gate(s, exec, "/x", "full");
    await gate(s, exec, "/x", "fast");
    await gate(s, exec, "/x", "deploy");
    await gate(s, exec, "/x", "full", [], { BUILDQ_CLASS: "background" });
    expect(envs[0]).toMatchObject({ BUILDQ_URGENT: "0", BUILDQ_CLASS: "normal" });
    expect(envs[1]).toMatchObject({ BUILDQ_URGENT: "0", BUILDQ_CLASS: "normal" });
    expect(envs[2]?.BUILDQ_URGENT).toBe(process.env.BUILDQ_URGENT === "0" ? "0" : "1");
    expect(envs[2]?.BUILDQ_CLASS).toBeUndefined();
    expect(envs[3]).toMatchObject({ BUILDQ_CLASS: "background" });
  });
});

describe("kit() and gate()", () => {
  test("status lines on stdout before the JSON do not fail a green gate", async () => {
    const out = `kit gate full: reusing the offloaded pass of this exact tree\n${OK}\n`;
    expect(await gate(s, fake(out), "/x", "full")).toMatchObject({ ok: true });
  });
  test("exit 0 without JSON: kit() reports it, the gate counts the exit code as the verdict", async () => {
    const stderr =
      "kit gate full: reusing the offloaded pass of this exact tree\nkit gate full: posted kit/gate-full success on bbd20096eaf7";
    const r = await kit(s, fake("", 0, stderr), "/x", "gate full");
    expect(r).toMatchObject({ code: 1, status: "error", noJson: true, exit: 0 });
    expect(r.reason).toContain("no JSON on stdout");
    expect(await gate(s, fake("", 0, stderr), "/x", "full")).toMatchObject({ ok: true, reason: "" });
  });
  test("a failing gate stays failed, with or without JSON", async () => {
    const red = JSON.stringify({
      status: "error",
      reason: "gate full failed: test",
      data: { steps: [{ id: "test", status: "failed" }] },
      next: [],
    });
    expect(await gate(s, fake(red, 5), "/x", "full")).toMatchObject({ ok: false, reason: "gate full failed: test" });
    expect(await gate(s, fake("", 5, "boom"), "/x", "full")).toMatchObject({ ok: false });
    expect(await gate(s, fake("", 3, "login"), "/x", "full")).toMatchObject({ ok: false, needsHuman: true });
  });
});
