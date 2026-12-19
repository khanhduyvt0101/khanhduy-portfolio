import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  failureVerdict,
  fill,
  parseConfig,
  parseTargetLine,
  selectTargets,
  type TargetsConfig,
  wrapVerdict,
} from "./release-targets-cli.ts";

const CLI = join(import.meta.dir, "release-targets-cli.ts");

const cfg = (state: string, dir: string): TargetsConfig => ({
  state,
  always: "^bun\\.lock$",
  targets: [
    {
      id: "api",
      changed: "^server/",
      live: `cat ${dir}/live-api`,
      build: `echo built {sha7} > ${dir}/build-api`,
      deploy: `[ -e ${dir}/fail-api ] && exit 7; echo {sha7} > ${dir}/live-api`,
      restore: `echo {previous} > ${dir}/live-api`,
      check: `[ -n {current} ]`,
      selfRestores: true,
    },
    {
      id: "web",
      changed: "^web/",
      live: `cat ${dir}/live-web`,
      deploy: `[ -e ${dir}/fail-web ] && exit 7; echo {sha7} > ${dir}/live-web`,
      restore: `echo {previous} > ${dir}/live-web`,
    },
  ],
});

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "release-targets-"));
  const git = (...a: string[]) => spawnSync("git", a, { cwd: dir, encoding: "utf8" }).stdout.trim();
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "README"), "x");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const commit = (path: string) => {
    spawnSync("bash", ["-c", `mkdir -p "$(dirname ${path})" && echo $RANDOM >> ${path}`], { cwd: dir });
    git("add", ".");
    git("commit", "-qm", path);
    return git("rev-parse", "HEAD");
  };
  writeFileSync(join(dir, "live-api"), "old-api\n");
  writeFileSync(join(dir, "live-web"), "old-web\n");
  const conf = join(dir, "targets.json");
  writeFileSync(conf, JSON.stringify(cfg(join(dir, "state", "prev.json"), dir)));
  const cli = (verb: string[], env: Record<string, string> = {}) => {
    const result = join(dir, "result.json");
    writeFileSync(result, "");
    const r = spawnSync("bun", [CLI, ...verb, conf], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, KIT_RESULT: result, ...env },
    });
    const text = readFileSync(result, "utf8");
    return { code: r.status, out: r.stdout + r.stderr, result: text ? JSON.parse(text) : null };
  };
  return { dir, base, commit, cli };
}

describe("release-targets pure parts", () => {
  test("config: required fields and duplicate ids", () => {
    expect(() => parseConfig('{"state":"s","targets":[]}')).toThrow("targets[]");
    expect(() => parseConfig('{"state":"s","targets":[{"id":"a","changed":"x","live":"l","deploy":"d"}]}')).toThrow(
      "restore",
    );
  });
  test("selection by path, `always` selects every target", () => {
    const c = cfg("s", "/d");
    expect(selectTargets(c, ["web/x"]).map((t) => t.id)).toEqual(["web"]);
    expect(selectTargets(c, ["docs/x"])).toEqual([]);
    expect(selectTargets(c, ["bun.lock"]).map((t) => t.id)).toEqual(["api", "web"]);
  });
  test("select: extra ids join, a failed select (null) selects every target", () => {
    const c = cfg("s", "/d");
    expect(selectTargets(c, ["docs/x"], ["web"]).map((t) => t.id)).toEqual(["web"]);
    expect(selectTargets(c, ["docs/x"], null).map((t) => t.id)).toEqual(["api", "web"]);
  });
  test("placeholders are shell-quoted", () => {
    expect(fill("deploy {sha7} {previous}", { sha7: "abc", previous: "a'b" })).toBe("deploy 'abc' 'a'\\''b'");
  });
  test("failure table: 4 nothing switched, 5 only self-restoring + back, else 1", () => {
    const c = cfg("s", "/d").targets;
    expect(failureVerdict(c, [], {}, {}).exit).toBe(4);
    expect(failureVerdict(c, ["api"], { api: "a" }, { api: "a" }).exit).toBe(5);
    expect(failureVerdict(c, ["api"], { api: "a" }, { api: "b" }).exit).toBe(1);
    expect(failureVerdict(c, ["api", "web"], { api: "a", web: "w" }, { api: "a", web: "w" }).exit).toBe(1);
  });
});

describe("release-targets cli", () => {
  test("noop when no target changed", () => {
    const r = repo();
    const head = r.commit("docs/a.md");
    const out = r.cli(["run"], { KIT_COMMIT: head, KIT_LAST_DEPLOYED: r.base });
    expect(out.code).toBe(0);
    expect(out.result.state).toBe("noop");
  });
  test("live: builds, ready marker, deploys, previous ids recorded, then rollback restores them", () => {
    const r = repo();
    r.commit("server/a.ts");
    const head = r.commit("web/a.ts");
    const ready = join(r.dir, "ready");
    const out = r.cli(["run"], { KIT_COMMIT: head, KIT_LAST_DEPLOYED: r.base, KIT_READY: ready });
    expect(out.code).toBe(0);
    expect(out.result.state).toBe("live");
    expect(out.result.targets.map((t: { previous: string }) => t.previous)).toEqual(["old-api", "old-web"]);
    expect(readFileSync(join(r.dir, "build-api"), "utf8")).toContain("built");
    expect(readFileSync(ready, "utf8")).toBe("");
    expect(r.cli(["rollback", "--check"]).code).toBe(0);
    expect(r.cli(["rollback"]).code).toBe(0);
    expect(readFileSync(join(r.dir, "live-api"), "utf8").trim()).toBe("old-api");
    expect(readFileSync(join(r.dir, "live-web"), "utf8").trim()).toBe("old-web");
  });
  test("a failed self-restoring deploy that is back = 5 restored", () => {
    const r = repo();
    const head = r.commit("server/a.ts");
    writeFileSync(join(r.dir, "fail-api"), "");
    const out = r.cli(["run"], { KIT_COMMIT: head, KIT_LAST_DEPLOYED: r.base });
    expect(out.code).toBe(5);
    expect(out.result.state).toBe("restored");
    expect(out.result.targets[0].restored).toBe("old-api");
  });
  test("a second target failing after the first switched = 1 (held, no second undo)", () => {
    const r = repo();
    r.commit("server/a.ts");
    const head = r.commit("web/a.ts");
    writeFileSync(join(r.dir, "fail-web"), "");
    const out = r.cli(["run"], { KIT_COMMIT: head, KIT_LAST_DEPLOYED: r.base });
    expect(out.code).toBe(1);
    expect(out.result.state).toBe("live");
  });
  test("select command adds a target from {from}..{commit}", () => {
    const r = repo();
    const head = r.commit("bun.lock2");
    const c = cfg(join(r.dir, "state", "prev.json"), r.dir);
    c.select = `git diff --name-only {from} {commit} | grep -q bun.lock2 && echo web`;
    writeFileSync(join(r.dir, "targets.json"), JSON.stringify(c));
    const out = r.cli(["run"], { KIT_COMMIT: head, KIT_LAST_DEPLOYED: r.base });
    expect(out.code).toBe(0);
    expect(out.result.targets.map((t: { id: string }) => t.id)).toEqual(["web"]);
  });
  test("a failed build switches nothing = 4 unchanged", () => {
    const r = repo();
    const head = r.commit("server/a.ts");
    const c = cfg(join(r.dir, "state", "prev.json"), r.dir);
    (c.targets[0] as { build: string }).build = "exit 3";
    writeFileSync(join(r.dir, "targets.json"), JSON.stringify(c));
    const out = r.cli(["run"], { KIT_COMMIT: head, KIT_LAST_DEPLOYED: r.base });
    expect(out.code).toBe(4);
    expect(out.result.state).toBe("unchanged");
    expect(readFileSync(join(r.dir, "live-api"), "utf8").trim()).toBe("old-api");
  });
});

describe("wrap: a product release command reports targets, the Kit writes the result", () => {
  const wrapRun = (script: string) => {
    const dir = mkdtempSync(join(tmpdir(), "release-wrap-"));
    const result = join(dir, "result.json");
    writeFileSync(result, "");
    const r = spawnSync("bun", [CLI, "wrap", "--", "bash", "-c", script], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, KIT_RESULT: result },
    });
    const text = readFileSync(result, "utf8");
    return { code: r.status, result: text ? JSON.parse(text) : null };
  };
  test("pure: lines and verdicts", () => {
    expect(parseTargetLine("spa\t@p/spa@1\t@p/spa@2\trepublish")).toEqual({
      id: "spa",
      previous: "@p/spa@1",
      current: "@p/spa@2",
      rollback: "republish",
    });
    expect(parseTargetLine("  ")).toBeNull();
    const t = (current: string | null) => ({ id: "a", previous: "1", current });
    expect(wrapVerdict(0, [])).toEqual({ exit: 0, state: "noop" });
    expect(wrapVerdict(0, [t("2")])).toEqual({ exit: 0, state: "live" });
    expect(wrapVerdict(0, [t("2"), t(null)])).toEqual({ exit: 1, state: "live" });
    expect(wrapVerdict(4, [t("2")])).toEqual({ exit: 4, state: "unchanged" });
    expect(wrapVerdict(1, [])).toEqual({ exit: 1, state: "live" });
  });
  test("live: every target proven; the command never sees KIT_RESULT", () => {
    const r = wrapRun(
      '[ -z "$KIT_RESULT" ] || exit 9; printf "spa\\t@p/spa@1\\t@p/spa@2\\trepublish\\nimg\\t\\tsha256:x\\tpointer\\n" >> "$KIT_TARGETS"',
    );
    expect(r.code).toBe(0);
    expect(r.result.state).toBe("live");
    expect(r.result.targets.map((x: { id: string; current: string }) => [x.id, x.current])).toEqual([
      ["spa", "@p/spa@2"],
      ["img", "sha256:x"],
    ]);
  });
  test("noop with the command's note; refused = 4 unchanged; a held target = 1", () => {
    const n = wrapRun('echo "no version plan" > "$KIT_NOTE"');
    expect([n.code, n.result.state, n.result.note]).toEqual([0, "noop", "no version plan"]);
    const u = wrapRun('echo "refused" > "$KIT_NOTE"; exit 4');
    expect([u.code, u.result.state, u.result.targets]).toEqual([4, "unchanged", []]);
    const h = wrapRun('printf "npm\\t@p/c@1\\t\\trepublish\\n" >> "$KIT_TARGETS"');
    expect([h.code, h.result.state]).toEqual([1, "live"]);
  });
});
