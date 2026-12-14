import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePlayLine, playsStatusBrief, readPlays } from "./src/plays.ts";

const cases = JSON.parse(readFileSync(join(import.meta.dir, "plays-cases.json"), "utf8")) as {
  valid: { line: string; play: unknown }[];
  invalid: { line: string; error: string }[];
};

test("plays: every shared case parses to the same play or fails with its reason", () => {
  for (const c of cases.valid) expect([c.line, parsePlayLine(c.line)] as unknown).toEqual([c.line, { play: c.play }]);
  for (const c of cases.invalid) {
    const r = parsePlayLine(c.line);
    expect("error" in r ? r.error : `parsed: ${c.line}`).toContain(c.error);
  }
});

test("plays: only bullet lines of the Plays section are read", () => {
  const md = [
    "## Communities",
    `- ${cases.valid[0]?.line.slice(2)}`,
    "## Plays",
    "Free text is ignored.",
    cases.valid[1]?.line,
    "- 2026-12-21 repost to dev.to, queued",
    "## Keywords",
    cases.valid[2]?.line,
  ].join("\n");
  const { plays, invalid } = readPlays(md);
  expect(plays.map((p) => p.type)).toEqual(["repost"]);
  expect(invalid).toHaveLength(1);
});

test("plays: the growth briefing reads the posting job's status file", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-plays-"));
  try {
    const file = join(dir, "acme.json");
    writeFileSync(
      file,
      JSON.stringify({
        updated: "2026-12-22",
        plays: [
          { type: "repost", target: "https://acme.example/blog/a", channel: "devto", status: "scheduled 2026-12-23" },
          { type: "thread-reply", target: "https://forum.example/t/1", channel: "forum", status: "whatever" },
        ],
        invalid: [{ line: "- repost a", error: "needs 4 fields" }],
      }),
    );
    const brief = playsStatusBrief("acme", join(dir, "{product}.json"));
    expect(brief.plays).toEqual([
      "repost https://acme.example/blog/a devto: scheduled 2026-12-23",
      "thread-reply https://forum.example/t/1 forum: held unreadable status (whatever)",
    ]);
    expect(brief.invalid).toEqual(["- repost a -> needs 4 fields"]);
    expect(() => playsStatusBrief("other", join(dir, "{product}.json"))).toThrow("no plays status yet");
    expect(() => playsStatusBrief("acme", "")).toThrow("KIT_PLAYS_STATUS");
    // the host file names it when the environment does not (the runner reads host settings itself)
    const hostFile = join(dir, "host.env");
    writeFileSync(hostFile, `KIT_PLAYS_STATUS=${join(dir, "{product}.json")}\n`);
    const saved = { host: process.env.KIT_HOST_ENV, plays: process.env.KIT_PLAYS_STATUS };
    process.env.KIT_HOST_ENV = hostFile;
    delete process.env.KIT_PLAYS_STATUS;
    try {
      expect(playsStatusBrief("acme").updated).toBe("2026-12-22");
    } finally {
      if (saved.host === undefined) delete process.env.KIT_HOST_ENV;
      else process.env.KIT_HOST_ENV = saved.host;
      if (saved.plays !== undefined) process.env.KIT_PLAYS_STATUS = saved.plays;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
