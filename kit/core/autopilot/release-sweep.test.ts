// release-sweep.ts: which `fixed` issues a release ships, against a real git history.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixedIssues, shippedFixes } from "./src/release-sweep.ts";
import type { Settings } from "./src/types.ts";
import { realExec } from "./src/util.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "kit-sweep-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const git = (...args: string[]) => {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const commit = (msg: string) => {
  git("commit", "-q", "--allow-empty", "-m", msg);
  return git("rev-parse", "HEAD");
};

test("ships fixes by work-state commit, PR merge commit or trailer; never a commit after or beside the release", async () => {
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  const byCommit = commit("fix: a");
  const byPr = commit("fix: b (#4)");
  commit("fix: c (#5)\n\nFixes: ACME-3, ACME-9");
  const release = commit("release: 1.2.0");
  const after = commit("fix: d");
  git("checkout", "-q", "-b", "side", byCommit);
  const beside = commit("fix: e");
  const issues = [
    { id: "ACME-1", commit: byCommit, pr_url: null },
    { id: "ACME-2", commit: null, pr_url: "https://git.example/acme/app/pulls/4" },
    { id: "ACME-3", commit: null, pr_url: null },
    { id: "ACME-4", commit: after, pr_url: null },
    { id: "ACME-5", commit: beside, pr_url: "https://git.example/acme/app/pulls/6" },
    { id: "ACME-6", commit: "e".repeat(40), pr_url: null },
  ];
  const merges: Record<string, string> = {
    "https://git.example/acme/app/pulls/4": byPr,
    "https://git.example/acme/app/pulls/6": beside,
  };
  const got = await shippedFixes(realExec, dir, release, issues, async (u) => merges[u] ?? null);
  expect(got).toEqual([
    { id: "ACME-1", commit: byCommit },
    { id: "ACME-2", commit: byPr },
    { id: "ACME-3", commit: expect.stringMatching(/^[0-9a-f]{40}$/) },
  ]);
  expect(await shippedFixes(realExec, dir, "not-a-sha", issues)).toEqual([]);
});

test("reads only `fixed` issues of the product with the read token; no url or token = cannot tell", async () => {
  const s = {
    watch: { url: "http://watch.test/", project: "acme", tokenEnv: "W", readTokenEnv: "R" },
  } as unknown as Settings;
  let seen = "";
  const fetcher = (async (url: URL, init?: RequestInit) => {
    seen = `${url} ${new Headers(init?.headers).get("authorization")}`;
    return Response.json({
      issues: [
        { short_id: "ACME-1", work: { state: "fixed", commit: "abc1234", pr_url: null } },
        { short_id: "ACME-2", work: { state: "released", commit: "abc1234" } },
      ],
    });
  }) as unknown as typeof fetch;
  expect(await fixedIssues(s, { R: "rt", W: "wt" }, fetcher)).toEqual([
    { id: "ACME-1", commit: "abc1234", pr_url: null },
  ]);
  expect(seen).toBe("http://watch.test/v1/issues?project=acme&work_state=fixed&status=all&limit=500 Bearer rt");
  expect(await fixedIssues(s, {}, fetcher)).toBeNull();
});
