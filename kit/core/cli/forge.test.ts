// `kit forge`: remote parsing and driver choice, the Forgejo driver against a mocked fetch, the GitHub driver against
// a recorded `gh` runner, and the CLI end to end against a fake `gh` and a local fake Forgejo API.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prDefaults } from "../autopilot/src/config.ts";
import { requiredStatus } from "./src/commands/forge.ts";
import { type Fetch, ForgejoDriver } from "./src/forge/forgejo.ts";
import { GitHubDriver, type RunResult } from "./src/forge/github.ts";
import {
  ForgeError,
  type ForgeRepo,
  fixesTrailers,
  parsePrRef,
  parseRemote,
  redact,
  resolveRepo,
} from "./src/forge/index.ts";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "kit-forge-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const MAIN = join(import.meta.dir, "src", "main.ts");

describe("driver choice", () => {
  test("remote URLs of every shape", () => {
    expect(parseRemote("https://github.com/acme/app.git")?.segments).toEqual(["acme", "app"]);
    expect(parseRemote("git@github.com:acme/app.git")).toMatchObject({ scheme: "ssh", host: "github.com" });
    expect(parseRemote("ssh://git@git.example.com:2222/acme/app.git")).toMatchObject({
      host: "git.example.com",
      hostPort: "git.example.com:2222",
      segments: ["acme", "app"],
    });
    expect(parseRemote("/srv/repos/app.git")).toBeNull();
    expect(parseRemote("file:///srv/repos/app.git")).toBeNull();
  });

  test("github.com = github; any other host = forgejo with its web base", () => {
    expect(resolveRepo("git@github.com:acme/app.git", {}, {})).toEqual({
      kind: "github",
      base: "https://github.com",
      owner: "acme",
      name: "app",
    });
    expect(resolveRepo("https://tok:x@git.example.com/acme/app.git", {}, {})).toEqual({
      kind: "forgejo",
      base: "https://git.example.com",
      owner: "acme",
      name: "app",
    });
    expect(resolveRepo("http://10.0.0.5:3000/acme/app", {}, {}).base).toBe("http://10.0.0.5:3000");
    // ssh on another port: the web base comes from config or the machine's env
    expect(resolveRepo("ssh://git@git.example.com:2222/acme/app.git", {}, {}).base).toBe("https://git.example.com");
    expect(resolveRepo("ssh://git@git.example.com:2222/acme/app.git", { url: "http://10.0.0.5:3000/" }, {}).base).toBe(
      "http://10.0.0.5:3000",
    );
    expect(
      resolveRepo("ssh://git@h:2222/acme/app.git", { url: "https://a" }, { KIT_FORGE_URL: "http://b:3000" }).base,
    ).toBe("http://b:3000");
    // a sub-path install, and a kind forced by config
    expect(resolveRepo("https://h.example.com/git/acme/app.git", { url: "https://h.example.com/git" }, {})).toEqual({
      kind: "forgejo",
      base: "https://h.example.com/git",
      owner: "acme",
      name: "app",
    });
    expect(resolveRepo("https://ghe.example.com/acme/app", { kind: "github" }, {}).kind).toBe("github");
    expect(() => resolveRepo("/srv/app.git", {}, {})).toThrow("no-remote");
    expect(() => resolveRepo("https://h/acme/app", {}, { KIT_FORGE: "svn" })).toThrow("usage");
  });

  test("PR refs and redaction", () => {
    expect(parsePrRef("https://github.com/acme/app/pull/12")).toEqual({ owner: "acme", name: "app", number: 12 });
    expect(parsePrRef("http://h:3000/acme/app/pulls/7")).toEqual({ owner: "acme", name: "app", number: 7 });
    expect(parsePrRef("#5").number).toBe(5);
    expect(() => parsePrRef("https://h/acme/app/issues/1")).toThrow("usage");
    expect(redact("https://bot:s3cret@h/x token=abc Authorization: token zzz")).not.toMatch(/s3cret|abc|zzz/);
  });
});

const FJ: ForgeRepo = { kind: "forgejo", base: "http://forge.test", owner: "acme", name: "app" };

/** A fetch that answers from a route table and records every call. */
function mockFetch(routes: Record<string, (body: unknown) => [number, unknown]>) {
  const calls: { method: string; path: string; body: unknown; auth: string | null }[] = [];
  const fn: Fetch = async (url, init) => {
    const path = url.replace(`${FJ.base}/api/v1`, "");
    const method = init?.method ?? "GET";
    const raw = init?.body;
    const body = typeof raw === "string" ? JSON.parse(raw) : raw instanceof FormData ? "form" : undefined;
    calls.push({ method, path, body, auth: new Headers(init?.headers).get("authorization") });
    const route = routes[`${method} ${path}`];
    const [status, out] = route ? route(body) : [404, { message: "not found" }];
    return new Response(out === undefined ? "" : JSON.stringify(out), { status });
  };
  return { fn, calls };
}

const apiPr = (over: Record<string, unknown> = {}) => ({
  number: 3,
  html_url: "http://forge.test/acme/app/pulls/3",
  state: "open",
  merged: false,
  title: "fix: x",
  head: { ref: "ap/fix", sha: "a".repeat(40) },
  base: { ref: "main" },
  merge_commit_sha: null,
  ...over,
});

describe("forgejo driver (mocked fetch)", () => {
  test("pr create, view, list; token only in the header", async () => {
    const body = join(tmp, "body.md");
    writeFileSync(body, "Gate passed.\n");
    const m = mockFetch({
      "POST /repos/acme/app/pulls": () => [201, apiPr()],
      "GET /repos/acme/app/pulls/3": () => [200, apiPr()],
      "GET /repos/acme/app/pulls?state=open&limit=50&page=1": () => [
        200,
        [apiPr(), apiPr({ number: 4, head: { ref: "other", sha: "b" } })],
      ],
    });
    const d = new ForgejoDriver(FJ, "t0k", m.fn);
    expect(await d.prCreate({ base: "main", head: "ap/fix", title: "fix: x", bodyFile: body })).toBe(
      "http://forge.test/acme/app/pulls/3",
    );
    expect(m.calls[0]).toMatchObject({ body: { base: "main", head: "ap/fix", body: "Gate passed.\n" } });
    expect(m.calls[0]?.auth).toBe("token t0k");
    expect((await d.prView("http://forge.test/acme/app/pulls/3")).headSha).toBe("a".repeat(40));
    expect((await d.prList({ head: "ap/fix", state: "open" })).map((p) => p.number)).toEqual([3]);
    await expect(d.prView("https://github.com/other/repo/pull/3")).rejects.toThrow("usage");
  });

  test("squash merge: GitHub-style subject, head pin, branch delete, merged commit read back", async () => {
    let merged = false;
    const m = mockFetch({
      "GET /repos/acme/app/pulls/3": () => [
        200,
        merged ? apiPr({ merged: true, merge_commit_sha: "c0ffee" }) : apiPr(),
      ],
      "POST /repos/acme/app/pulls/3/merge": () => {
        merged = true;
        return [200, undefined];
      },
      "GET /repos/acme/app/branches/ap%2Ffix": () => [200, { name: "ap/fix" }],
      "DELETE /repos/acme/app/branches/ap%2Ffix": () => [204, undefined],
    });
    const d = new ForgejoDriver(FJ, "t", m.fn);
    const pr = await d.prMerge("3", { style: "squash", deleteBranch: true, headSha: "a".repeat(40) });
    expect(pr).toMatchObject({ state: "merged", mergeCommit: "c0ffee" });
    expect(m.calls.find((c) => c.method === "POST")?.body).toEqual({
      Do: "squash",
      delete_branch_after_merge: true,
      MergeTitleField: "fix: x (#3)",
      head_commit_id: "a".repeat(40),
    });
    expect(m.calls.some((c) => c.method === "DELETE" && c.path.endsWith("/branches/ap%2Ffix"))).toBe(true);
    // an already merged PR is a success without a second merge
    const again = await d.prMerge("3", { style: "squash", deleteBranch: false });
    expect(again.state).toBe("merged");
    expect(m.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  test("pr close: a comment, then closed, the branch deleted; a merged PR is left as it is", async () => {
    let closed = false;
    const m = mockFetch({
      "GET /repos/acme/app/pulls/3": () => [200, closed ? apiPr({ state: "closed" }) : apiPr()],
      "POST /repos/acme/app/issues/3/comments": () => [201, {}],
      "PATCH /repos/acme/app/pulls/3": () => {
        closed = true;
        return [201, apiPr({ state: "closed" })];
      },
      "GET /repos/acme/app/branches/ap%2Ffix": () => [200, { name: "ap/fix", commit: { id: "a".repeat(40) } }],
      "DELETE /repos/acme/app/branches/ap%2Ffix": () => [204, undefined],
    });
    const d = new ForgejoDriver(FJ, "t", m.fn);
    expect((await d.prClose("3", { comment: "held", deleteBranch: true })).state).toBe("closed");
    // the branch is deleted only while it is still at the PR's head
    expect(m.calls.map((c) => c.method)).toEqual(["GET", "POST", "PATCH", "GET", "GET", "DELETE"]);
    expect(m.calls[1]?.body).toEqual({ body: "held" });
    expect(m.calls[2]?.body).toEqual({ state: "closed" });
    // closed already: nothing more is sent
    expect((await d.prClose("3", {})).state).toBe("closed");
    expect(m.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });

  test("squash merge keeps the branch's and the PR body's Fixes: trailers in the commit message", async () => {
    const m = mockFetch({
      "GET /repos/acme/app/pulls/3": () => [200, apiPr({ body: "Gate passed.\n\nFixes: APP-7" })],
      "GET /repos/acme/app/pulls/3/commits?limit=50": () => [
        200,
        [{ commit: { message: "fix: a\n\nFixes: app-7, APP-9\n" } }, { commit: { message: "chore: b" } }],
      ],
      "POST /repos/acme/app/pulls/3/merge": () => [200, undefined],
    });
    await new ForgejoDriver(FJ, "t", m.fn).prMerge("3", { style: "squash", deleteBranch: false });
    expect(m.calls.find((c) => c.method === "POST")?.body).toMatchObject({
      MergeTitleField: "fix: x (#3)",
      MergeMessageField: "Fixes: APP-7\nFixes: APP-9",
    });
    expect(fixesTrailers(["no trailer", "Fixes: nope", "  Fixes: WEB-12  "])).toEqual(["Fixes: WEB-12"]);
    // a rebase keeps the commits themselves: no message is written
    const r = mockFetch({
      "GET /repos/acme/app/pulls/3": () => [200, apiPr({ body: "Fixes: APP-7" })],
      "POST /repos/acme/app/pulls/3/merge": () => [200, undefined],
    });
    await new ForgejoDriver(FJ, "t", r.fn).prMerge("3", { style: "rebase", deleteBranch: false });
    expect(r.calls.find((c) => c.method === "POST")?.body).not.toHaveProperty("MergeMessageField");
  });

  test("stable error codes: style not allowed, head moved, not mergeable, no token, auth", async () => {
    const err = async (p: Promise<unknown>) => ((await p.catch((e) => e)) as ForgeError).code;
    const styleOff = mockFetch({
      "GET /repos/acme/app/pulls/3": () => [200, apiPr()],
      "POST /repos/acme/app/pulls/3/merge": () => [405, { message: "rebase is not allowed an allowed merge style" }],
    });
    expect(
      await err(new ForgejoDriver(FJ, "t", styleOff.fn).prMerge("3", { style: "rebase", deleteBranch: true })),
    ).toBe("merge-style-not-allowed");
    // a protected branch refusing a head without its required status is not a style problem (same HTTP 405)
    const unchecked = mockFetch({
      "GET /repos/acme/app/pulls/3": () => [200, apiPr()],
      "POST /repos/acme/app/pulls/3/merge": () => [405, { message: "Not all required status checks successful" }],
    });
    expect(
      await err(new ForgejoDriver(FJ, "t", unchecked.fn).prMerge("3", { style: "squash", deleteBranch: false })),
    ).toBe("status-checks-missing");
    const moved = mockFetch({ "GET /repos/acme/app/pulls/3": () => [200, apiPr()] });
    expect(
      await err(
        new ForgejoDriver(FJ, "t", moved.fn).prMerge("3", { style: "squash", deleteBranch: false, headSha: "b" }),
      ),
    ).toBe("head-moved");
    const conflict = mockFetch({
      "GET /repos/acme/app/pulls/3": () => [200, apiPr()],
      "POST /repos/acme/app/pulls/3/merge": () => [405, { message: "Please try again later" }],
    });
    expect(
      await err(new ForgejoDriver(FJ, "t", conflict.fn).prMerge("3", { style: "squash", deleteBranch: false })),
    ).toBe("not-mergeable");
    expect(await err(new ForgejoDriver(FJ, null, conflict.fn).prView("3"))).toBe("no-token");
    const empty = mockFetch({ "GET /repos/acme/app/pulls/3": () => [200, null] });
    expect(await err(new ForgejoDriver(FJ, "t", empty.fn).prView("3"))).toBe("forge-error");
    const denied = mockFetch({ "GET /user": () => [401, { message: "token is required" }] });
    const e = (await new ForgejoDriver(FJ, "s3cret", denied.fn).auth().catch((x) => x)) as ForgeError;
    expect(e.code).toBe("auth-failed");
    expect(e.message).not.toContain("s3cret");
  });

  test("statuses, release with an asset, repo info", async () => {
    const sha = "d".repeat(40);
    const m = mockFetch({
      [`POST /repos/acme/app/statuses/${sha}`]: (b) => [201, b],
      [`GET /repos/acme/app/commits/${sha}/status`]: () => [
        200,
        { sha, state: "success", statuses: [{ context: "Validate", status: "success", description: "ok" }] },
      ],
      "POST /repos/acme/app/releases": () => [201, { id: 9, html_url: "http://forge.test/acme/app/releases/tag/v1" }],
      "POST /repos/acme/app/releases/9/assets?name=app.txt": () => [201, { browser_download_url: "http://dl/app.txt" }],
      "GET /repos/acme/app": () => [
        200,
        {
          html_url: "http://forge.test/acme/app",
          name: "app",
          default_branch: "main",
          private: true,
          permissions: { push: true },
        },
      ],
    });
    const d = new ForgejoDriver(FJ, "t", m.fn);
    await d.statusSet(sha, { state: "success", context: "Validate", description: "ok" });
    expect(m.calls[0]?.body).toEqual({ state: "success", context: "Validate", description: "ok", target_url: "" });
    expect(await d.statusGet(sha)).toEqual({
      sha,
      state: "success",
      statuses: [{ context: "Validate", state: "success", description: "ok", targetUrl: "" }],
    });
    const asset = join(tmp, "app.txt");
    writeFileSync(asset, "bin");
    const rel = await d.releaseCreate({ tag: "v1", target: sha, assets: [asset], draft: false, prerelease: false });
    expect(rel).toEqual({
      tag: "v1",
      url: "http://forge.test/acme/app/releases/tag/v1",
      assets: ["http://dl/app.txt"],
    });
    expect(m.calls.find((c) => c.path.includes("/assets"))?.body).toBe("form");
    expect(await d.repoInfo()).toMatchObject({ kind: "forgejo", defaultBranch: "main", private: true, canPush: true });
  });
});

describe("github driver (recorded gh)", () => {
  const GH: ForgeRepo = { kind: "github", base: "https://github.com", owner: "acme", name: "app" };
  const recorder = (answers: Record<string, RunResult>) => {
    const seen: string[][] = [];
    const run = (args: string[]) => {
      seen.push(args);
      return answers[args.slice(0, 2).join(" ")] ?? { code: 0, stdout: "", stderr: "" };
    };
    return { run, seen };
  };

  test("pr create and merge are the runner's former gh command lines", async () => {
    const r = recorder({
      "pr create": { code: 0, stdout: "https://github.com/acme/app/pull/12\n", stderr: "" },
      "pr view": { code: 1, stdout: "", stderr: "HTTP 502" },
    });
    const d = new GitHubDriver(GH, r.run);
    expect(await d.prCreate({ base: "main", head: "b", title: "t", bodyFile: "/x/body.md" })).toBe(
      "https://github.com/acme/app/pull/12",
    );
    expect(r.seen[0]).toEqual([
      "pr",
      "create",
      "--base",
      "main",
      "--head",
      "b",
      "--title",
      "t",
      "--body-file",
      "/x/body.md",
    ]);
    // a failed read after a successful merge is still a merge
    const pr = await d.prMerge("https://github.com/acme/app/pull/12", { style: "squash", deleteBranch: true });
    expect(pr.state).toBe("merged");
    expect(r.seen[1]).toEqual(["pr", "merge", "https://github.com/acme/app/pull/12", "--squash", "--delete-branch"]);
  });

  test("gh's rebase refusal keeps its text and gains the stable code", async () => {
    const r = recorder({
      "pr merge": { code: 1, stdout: "", stderr: "GraphQL: Rebase merges are not allowed on this repository" },
    });
    const e = (await new GitHubDriver(GH, r.run)
      .prMerge("https://github.com/acme/app/pull/1", { style: "rebase", deleteBranch: true })
      .catch((x) => x)) as ForgeError;
    expect(e.code).toBe("merge-style-not-allowed");
    expect(e.message).toMatch(/Rebase merges are not allowed/);
  });

  test("gh's required-status refusal is status-checks-missing, not a merge style", async () => {
    const r = recorder({
      "pr merge": {
        code: 1,
        stdout: "",
        stderr: 'X Pull request acme/app#1 is not mergeable: Required status check "kit/gate-full" is expected.',
      },
    });
    const e = (await new GitHubDriver(GH, r.run)
      .prMerge("https://github.com/acme/app/pull/1", { style: "squash", deleteBranch: true })
      .catch((x) => x)) as ForgeError;
    expect(e.code).toBe("status-checks-missing");
  });

  test("statuses and release through gh api / gh release", async () => {
    const r = recorder({
      "api repos/acme/app/commits/abc/status": { code: 0, stdout: "", stderr: "" },
    });
    const d = new GitHubDriver(GH, (args) => {
      r.seen.push(args);
      if (args[0] === "api" && args[1]?.endsWith("/status"))
        return { code: 0, stdout: JSON.stringify({ sha: "abc", state: "pending", statuses: [] }), stderr: "" };
      if (args[0] === "release")
        return { code: 0, stdout: "https://github.com/acme/app/releases/tag/v1\n", stderr: "" };
      return { code: 0, stdout: "{}", stderr: "" };
    });
    await d.statusSet("abc", { state: "success", context: "Validate" });
    expect(r.seen[0]).toEqual([
      "api",
      "-X",
      "POST",
      "repos/acme/app/statuses/abc",
      "-f",
      "state=success",
      "-f",
      "context=Validate",
    ]);
    expect((await d.statusGet("abc")).state).toBe("none");
    const rel = await d.releaseCreate({ tag: "v1", assets: ["dist/a.zip"], draft: false, prerelease: false });
    expect(rel.url).toBe("https://github.com/acme/app/releases/tag/v1");
    expect(r.seen.at(-1)).toEqual(["release", "create", "v1", "dist/a.zip", "-R", "acme/app", "--notes", ""]);
  });
});

test("autopilot PR defaults call kit forge next to the runner's own module", () => {
  const d = prDefaults(join(import.meta.dir, "..", "autopilot"));
  expect(d.open).toBe(
    `bun '${MAIN}' forge pr create --base {base} --head {branch} --title {title} --body-file {body_file}`,
  );
  expect(d.merge).toBe(`bun '${MAIN}' forge pr merge {url} {strategy} --delete-branch --head-sha {head}`);
});

test("status require: only a success of the named context passes (a tag goes on a green commit)", () => {
  const statuses = [
    { context: "kit/gate-full", state: "success" },
    { context: "other", state: "failure" },
  ];
  expect(requiredStatus({ statuses }, "kit/gate-full")).toEqual({ ok: true, state: "success" });
  expect(requiredStatus({ statuses }, "other")).toEqual({ ok: false, state: "failure" });
  expect(requiredStatus({ statuses: [{ context: "kit/gate-full", state: "pending" }] }, "kit/gate-full").ok).toBe(
    false,
  );
  expect(requiredStatus({ statuses: [] }, "kit/gate-full")).toEqual({ ok: false, state: "none" });
});

describe("kit forge CLI", () => {
  const clean: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(clean))
    if (k.startsWith("GIT_") || k.startsWith("KIT_FORGE") || k === "FORGEJO_TOKEN") delete clean[k];
  const repo = (name: string, origin: string) => {
    const dir = join(tmp, name);
    mkdirSync(dir, { recursive: true });
    for (const a of [
      ["init", "-q", "-b", "main"],
      ["remote", "add", "origin", origin],
    ])
      spawnSync("git", a, { cwd: dir, env: clean as NodeJS.ProcessEnv });
    return dir;
  };
  const cli = (dir: string, env: Record<string, string>, ...args: string[]) => {
    const r = spawnSync(process.execPath, [MAIN, "forge", ...args], {
      cwd: dir,
      env: { ...clean, ...env } as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  // async: the fake API below is served by this same process, so the CLI must not block its event loop
  const cliAsync = async (dir: string, env: Record<string, string>, ...args: string[]) => {
    const p = Bun.spawn([process.execPath, MAIN, "forge", ...args], {
      cwd: dir,
      env: { ...clean, ...env } as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    return { code, out: out.trim(), err: err.trim() };
  };

  test("github origin: pr create prints only the URL from gh; the merge error is matchable", () => {
    const bin = join(tmp, "bin");
    mkdirSync(bin, { recursive: true });
    const log = join(tmp, "gh.log");
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\necho "$@" >> ${log}\ncase "$1 $2" in\n"pr create") echo https://github.com/acme/app/pull/5;;\n"pr view") echo '{"number":5,"url":"https://github.com/acme/app/pull/5","state":"OPEN","title":"t","headRefName":"b","headRefOid":"${"c".repeat(40)}","baseRefName":"main"}';;\n"api repos/acme/app/commits/${"c".repeat(40)}/status") echo '{"sha":"${"c".repeat(40)}","state":"success","statuses":[{"context":"kit/gate-full","state":"success"}]}';;\n"pr merge") case "$*" in *--rebase*) echo "Rebase merges are not allowed on this repository" >&2; exit 1;; esac;;\nesac\n`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    const dir = repo("gh-repo", "git@github.com:acme/app.git");
    const env = { PATH: `${bin}:${process.env.PATH}` };
    const made = cli(dir, env, "pr", "create", "--base", "main", "--head", "b", "--title", "t", "--body", "x");
    expect(made).toMatchObject({ code: 0, out: "https://github.com/acme/app/pull/5" });
    const rebase = cli(
      dir,
      env,
      "pr",
      "merge",
      "https://github.com/acme/app/pull/5",
      "--rebase",
      "--delete-branch",
      "--no-gate",
    );
    expect(rebase.code).toBe(1);
    expect(rebase.err).toMatch(/^merge-style-not-allowed: Rebase merges are not allowed/);
    expect(cli(dir, env, "pr", "merge", "https://github.com/acme/app/pull/5", "--squash", "--no-gate").code).toBe(0);
    expect(cli(dir, env, "bogus").code).toBe(1);
  });

  test("forgejo origin: token from env, API at the origin's base; no token = exit 2", async () => {
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        seen.push(`${req.method} ${url.pathname}${url.search} ${req.headers.get("authorization")}`);
        if (url.pathname === "/api/v1/repos/acme/app/pulls" && req.method === "POST")
          return Response.json({ number: 1, html_url: `${url.origin}/acme/app/pulls/1` }, { status: 201 });
        if (url.pathname === "/api/v1/user") return Response.json({ login: "bot" });
        return Response.json({ message: "not found" }, { status: 404 });
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const dir = repo("fj-repo", `${base}/acme/app.git`);
      const made = await cliAsync(
        dir,
        { KIT_FORGE_TOKEN: "tk" },
        "pr",
        "create",
        "--base",
        "main",
        "--head",
        "b",
        "--title",
        "t",
      );
      expect(made).toMatchObject({ code: 0, out: `${base}/acme/app/pulls/1` });
      expect(seen[0]).toBe("POST /api/v1/repos/acme/app/pulls token tk");
      const auth = JSON.parse((await cliAsync(dir, { KIT_FORGE_TOKEN: "tk" }, "auth", "--json")).out);
      expect(auth.data).toMatchObject({ kind: "forgejo", login: "bot", owner: "acme", repo: "app" });
      // no env token and no git credential: login needed
      const none = await cliAsync(
        dir,
        { HOME: tmp, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        "auth",
        "--json",
      );
      expect(none.code).toBe(2);
      expect(JSON.parse(none.out).data.error).toBe("no-token");
      expect((await cliAsync(dir, { KIT_FORGE_TOKEN: "tk" }, "repo", "info")).err).toMatch(/^not-found: /);
    } finally {
      server.stop(true);
    }
  });
  test("--dry-run: every writing action makes 0 writing calls on the forge and answers its plan", async () => {
    const seen: string[] = [];
    const sha = "a".repeat(40);
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        const p = url.pathname.replace("/api/v1/repos/acme/app", "");
        seen.push(`${req.method} ${p}`);
        if (p === "/pulls/7" && req.method === "GET")
          return Response.json({
            number: 7,
            html_url: `${url.origin}/acme/app/pulls/7`,
            state: "open",
            merged: false,
            title: "t",
            head: { ref: "b", sha },
            base: { ref: "main" },
            merge_commit_sha: null,
          });
        if (p === `/commits/${sha}/status`) return Response.json({ sha, state: "", statuses: [] });
        return Response.json({ message: "not found" }, { status: 404 });
      },
    });
    try {
      const dir = repo("fj-dry", `http://127.0.0.1:${server.port}/acme/app.git`);
      const env = { KIT_FORGE_TOKEN: "tk" };
      const runs = [
        ["pr", "merge", "7", "--squash", "--delete-branch"],
        ["pr", "create", "--base", "main", "--head", "b", "--title", "t"],
        ["pr", "close", "7"],
        ["status", "set", sha, "--state", "success", "--context", "kit/gate-full"],
        ["release", "create", "v1", "--target", sha],
      ];
      for (const r of runs) {
        const out = await cliAsync(dir, env, ...r, "--dry-run", "--json");
        expect(out.code).toBe(0);
        const doc = JSON.parse(out.out);
        expect(doc.data.dryRun).toBe(true);
        expect(doc.data.plan[0].action).toBe(`${r[0]}-${r[1]}`);
      }
      const merge = JSON.parse((await cliAsync(dir, env, ...(runs[0] as string[]), "--dry-run", "--json")).out);
      expect(merge.data).toMatchObject({ head: sha, gate: "none" });
      // an unreadable PR still answers the plan (reads are best effort)
      const lost = JSON.parse((await cliAsync(dir, env, "pr", "merge", "8", "--dry-run", "--json")).out);
      expect(lost.data).toMatchObject({
        dryRun: true,
        head: "unknown",
        gate: "unknown",
        plan: [{ action: "pr-merge" }],
      });
      expect(seen.filter((l) => !l.startsWith("GET "))).toEqual([]);
    } finally {
      server.stop(true);
    }
  });
});
