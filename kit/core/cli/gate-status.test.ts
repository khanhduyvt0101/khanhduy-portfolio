// Gate verdict -> commit status `kit/gate-<gate>`: when to post, the clean-head rule, the local record shared by
// worktrees, publishing only pushed commits, never failing on a forge problem, and `kit forge pr merge` publishing
// the recorded verdict of the PR head (fake Forgejo API, CLI spawned async).
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanHead,
  describe as describeText,
  ensureGateStatus,
  fullGateArgs,
  isPushed,
  publishRecordedForHead,
  readVerdict,
  recordGateWrites,
  recordVerdict,
  reportGate,
  wantsStatus,
} from "./src/forge/gate-status.ts";
import { type CombinedStatus, type Driver, ForgeError, type StatusSet } from "./src/forge/index.ts";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "kit-gate-status-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const MAIN = join(import.meta.dir, "src", "main.ts");

const clean: Record<string, string | undefined> = { ...process.env };
for (const k of Object.keys(clean))
  if (k.startsWith("GIT_") || k.startsWith("KIT_") || k === "FORGEJO_TOKEN" || k === "BUILDQ_JOB") delete clean[k];
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, env: clean as NodeJS.ProcessEnv, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A repo with one commit and a bare origin; `push` makes the commit known to the remote-tracking refs. */
function repo(name: string, origin?: string) {
  const dir = join(tmp, name);
  const bare = join(tmp, `${name}.git`);
  git(tmp, "init", "-q", "--bare", "-b", "main", bare);
  git(tmp, "init", "-q", "-b", "main", dir);
  git(dir, "config", "user.email", "t@example.test");
  git(dir, "config", "user.name", "t");
  git(dir, "remote", "add", "origin", origin ?? bare);
  writeFileSync(join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "one");
  return { dir, bare, sha: git(dir, "rev-parse", "HEAD") };
}

/** Driver stand-in: records statuses, can refuse. */
function fakeDriver(
  over: Partial<{ fail: ForgeError; statuses: CombinedStatus["statuses"]; required: string[] | Error }> = {},
) {
  const posted: { sha: string; o: StatusSet }[] = [];
  const d = {
    repo: { kind: "forgejo", base: "http://f", owner: "acme", name: "app" },
    async statusSet(sha: string, o: StatusSet) {
      if (over.fail) throw over.fail;
      posted.push({ sha, o });
    },
    async statusGet(sha: string): Promise<CombinedStatus> {
      const statuses = [
        ...(over.statuses ?? []),
        ...posted.filter((p) => p.sha === sha).map((p) => ({ ...p.o, description: "", targetUrl: "" })),
      ];
      return { sha, state: statuses.length ? "success" : "none", statuses } as CombinedStatus;
    },
    async branchProtection(branch: string) {
      if (over.required instanceof Error) throw over.required;
      return { branch, protected: true, requiredContexts: over.required ?? ["kit/gate-full"] };
    },
  } as unknown as Driver;
  return { d, posted };
}

describe("when a gate posts", () => {
  test("the gate reports that files changed without attributing them to a step", () => {
    const dir = join(tmp, "gate-change-message");
    const source = mkdtempSync(join(tmp, "gate-warning-source-"));
    mkdirSync(join(source, "templates/product"), { recursive: true });
    writeFileSync(join(source, "kit.json"), '{"name":"kit","version":"0.2.0"}');
    const init = spawnSync(process.execPath, [MAIN, "init", "product", "--id", "demo", "--dir", dir, "--kit", source], {
      cwd: tmp,
      env: clean,
      encoding: "utf8",
    });
    expect(init.status, init.stderr).toBe(0);
    git(dir, "config", "user.name", "fixture");
    git(dir, "config", "user.email", "fixture@example.test");
    writeFileSync(join(dir, "a.txt"), "original\n");
    writeFileSync(
      join(dir, "kit.config.ts"),
      'export default { gates: { full: [{ id: "write", run: "printf changed > a.txt" }] } };',
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "gate fixture");
    const result = spawnSync(process.execPath, [MAIN, "gate", "full", "--no-status"], {
      cwd: dir,
      env: { ...clean, KIT_GATE_OFFLOADED: "1" },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("files changed during the run: a.txt");
    expect(result.stderr).not.toContain("steps changed");
  });

  test("full by default; --status for others; never opted out, offloaded or inside a build-queue job", () => {
    expect(wantsStatus("full", {}, {})).toBe(true);
    expect(wantsStatus("fast", {}, {})).toBe(false);
    expect(wantsStatus("deploy", { status: true }, {})).toBe(true);
    expect(wantsStatus("deploy", {}, { KIT_GATE_STATUS: "1" })).toBe(true);
    expect(wantsStatus("full", { "no-status": true }, {})).toBe(false);
    expect(wantsStatus("full", {}, { KIT_GATE_STATUS: "0" })).toBe(false);
    expect(wantsStatus("full", {}, { KIT_GATE_OFFLOADED: "1" })).toBe(false);
    expect(wantsStatus("full", {}, { BUILDQ_JOB: "j1" })).toBe(false);
  });

  test("only a clean committed tree has a head to prove; descriptions fit GitHub's 140 chars", () => {
    const { dir, sha } = repo("clean");
    expect(cleanHead(dir)).toBe(sha);
    writeFileSync(join(dir, "new.txt"), "x\n");
    expect(cleanHead(dir)).toBeNull();
    writeFileSync(join(dir, ".gitignore"), "new.txt\n.gitignore\n");
    expect(cleanHead(dir)).toBe(sha);
    writeFileSync(join(dir, "a.txt"), "changed\n");
    expect(cleanHead(dir)).toBeNull();
    expect(describeText("x".repeat(200))).toHaveLength(140);
    expect(describeText("short")).toBe("short");
  });

  test("files a gate step rewrote stay clean for the next gate of the same head, until someone edits them", () => {
    const { dir, sha } = repo("gen");
    // run 1 starts clean; a step regenerates a tracked file (a type generator) and writes an untracked one
    writeFileSync(join(dir, "a.txt"), "generated\n");
    writeFileSync(join(dir, "gen.d.ts"), "x\n");
    expect(cleanHead(dir)).toBeNull();
    expect(recordGateWrites(dir, sha, [])).toEqual(["a.txt", "gen.d.ts"]);
    // run 2 of the same head: still proves HEAD (it regenerates the same files from HEAD's inputs)
    expect(cleanHead(dir)).toBe(sha);
    expect(recordGateWrites(dir, sha, ["a.txt", "gen.d.ts"])).toEqual([]);
    expect(cleanHead(dir)).toBe(sha);
    // a hand edit of a generated file, or any other change, is the user's again
    writeFileSync(join(dir, "a.txt"), "hand edit\n");
    expect(cleanHead(dir)).toBeNull();
    writeFileSync(join(dir, "a.txt"), "generated\n");
    writeFileSync(join(dir, "mine.txt"), "x\n");
    expect(cleanHead(dir)).toBeNull();
    // a run that started with the user's change never records it as generated
    expect(recordGateWrites(dir, sha, ["a.txt", "gen.d.ts", "mine.txt"])).toEqual([]);
    expect(cleanHead(dir)).toBeNull();
    rmSync(join(dir, "mine.txt"));
    expect(cleanHead(dir)).toBe(sha);
    // another head: the record does not carry over
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "two");
    writeFileSync(join(dir, "a.txt"), "again\n");
    expect(cleanHead(dir)).toBeNull();
  });
});

describe("before a merge: the head gets its kit/gate-full", () => {
  test("missing and required: runs the gate here when the checkout is at the head; a red gate stops the merge", async () => {
    const { dir, sha } = repo("ensure");
    const ran: string[] = [];
    const { d, posted } = fakeDriver();
    const pass = async (where: string) => {
      ran.push(where);
      recordVerdict(where, { sha, gate: "full", state: "success", description: "gate full passed" });
      return 0;
    };
    // commit not on a remote-tracking ref: the gate only records; ensure publishes the record
    expect(await ensureGateStatus(dir, d, sha, undefined, pass)).toBe(
      `ran kit gate full on ${sha.slice(0, 12)}: kit/gate-full success`,
    );
    expect(ran).toEqual([dir]);
    expect(posted.map((p) => [p.sha, p.o.context, p.o.state])).toEqual([[sha, "kit/gate-full", "success"]]);
    // green now: nothing to do
    expect(await ensureGateStatus(dir, d, sha, undefined, pass)).toBe("");
    expect(ran).toHaveLength(1);
    // a failed gate refuses the merge with the stable code
    const red = fakeDriver();
    const failed = (await ensureGateStatus(dir, red.d, sha, undefined, async () => 5).catch((e) => e)) as ForgeError;
    expect(failed.code).toBe("status-checks-missing");
    // the branch protection is not consulted (unreadable for a bot token on Forgejo, or not requiring it): gated
    const unreadable = fakeDriver({ required: new ForgeError("auth-failed", "403") });
    let n = 0;
    await ensureGateStatus(dir, unreadable.d, sha, undefined, async (w) => (n++, pass(w)));
    expect(n).toBe(1);
  });

  test("not required by the branch protection: still gated (every merge needs the proof)", async () => {
    const { dir, sha } = repo("ensure-unprotected");
    let ran = 0;
    const gate = async (where: string) => {
      ran++;
      recordVerdict(where, { sha, gate: "full", state: "success", description: "gate full passed" });
      return 0;
    };
    expect(await ensureGateStatus(dir, fakeDriver({ required: [] }).d, sha, undefined, gate)).toMatch(
      /^ran kit gate full/,
    );
    expect(ran).toBe(1);
  });

  test("the merge gate runs affected-only against the PR's base (no base: every step)", async () => {
    const { dir, sha } = repo("ensure-affected");
    const bases: (string | undefined)[] = [];
    const { d } = fakeDriver();
    await ensureGateStatus(dir, d, sha, "main", async (_w, base) => (bases.push(base), 0));
    expect(bases).toEqual(["main"]);
    expect(fullGateArgs("/r", "main")).toEqual(["gate", "full", "--dir", "/r", "--affected", "--base", "origin/main"]);
    expect(fullGateArgs("/r")).toEqual(["gate", "full", "--dir", "/r"]);
  });

  test("opted out, or the checkout is elsewhere: no gate run", async () => {
    const { dir, sha } = repo("ensure-skip");
    let ran = 0;
    const gate = async () => (ran++, 0);
    writeFileSync(join(dir, "dirty.txt"), "x\n");
    expect(await ensureGateStatus(dir, fakeDriver().d, sha, undefined, gate)).toMatch(/not cleanly at it/);
    expect(await ensureGateStatus(dir, fakeDriver().d, "f".repeat(40), undefined, gate)).toMatch(/not cleanly at it/);
    process.env.KIT_GATE_STATUS = "0";
    try {
      expect(await ensureGateStatus(dir, fakeDriver().d, sha, undefined, gate)).toBe("");
    } finally {
      delete process.env.KIT_GATE_STATUS;
    }
    expect(ran).toBe(0);
  });
});

describe("record and publish", () => {
  test("unpushed: recorded, nothing posted; pushed: posted with context, duration text and link", async () => {
    const { dir, sha } = repo("pub");
    const { d, posted } = fakeDriver();
    const logs: string[] = [];
    const v = { sha, gate: "full", state: "success" as const, description: "gate full passed, 41.2s" };
    const first = await reportGate(
      dir,
      v,
      (l) => logs.push(l),
      async () => d,
    );
    expect(first).toMatchObject({ posted: false });
    expect(first.reason).toContain("not pushed");
    expect(first.reason).toContain("after pushing, rerun `kit gate full`");
    expect(posted).toEqual([]);
    expect(readVerdict(dir, sha, "full")).toMatchObject({ state: "success", description: v.description });
    expect(readVerdict(dir, sha, "fast")).toBeNull();

    git(dir, "push", "-q", "-u", "origin", "main");
    expect(isPushed(dir, sha)).toBe(true);
    const second = await reportGate(
      dir,
      { ...v, targetUrl: "https://hub.example/runs/1" },
      (l) => logs.push(l),
      async () => d,
    );
    expect(second).toEqual({ posted: true, reason: "" });
    expect(posted).toEqual([
      {
        sha,
        o: {
          state: "success",
          context: "kit/gate-full",
          description: "gate full passed, 41.2s",
          targetUrl: "https://hub.example/runs/1",
        },
      },
    ]);
    expect(logs.at(-1)).toContain("posted kit/gate-full success");
  });

  test("a forge problem (no token, no remote) is a warning, never a throw", async () => {
    const { dir, sha } = repo("warn");
    git(dir, "push", "-q", "-u", "origin", "main");
    const { d } = fakeDriver({ fail: new ForgeError("no-token", "no login for http://f") });
    const logs: string[] = [];
    const v = { sha, gate: "full", state: "failure" as const, description: "gate full failed: a; 3s" };
    const out = await reportGate(
      dir,
      v,
      (l) => logs.push(l),
      async () => d,
    );
    expect(out.posted).toBe(false);
    expect(out.reason).toMatch(/^no-token: /);
    expect(logs.at(-1)).toContain("warning");
    // the real opener on a repo whose origin is a local path: no-remote, still no throw
    expect((await reportGate(dir, v, () => {})).reason).toMatch(/^no-remote: /);
  });

  test("before a merge: a recorded pass replaces a missing or red status; a recorded failure never hides a pass", async () => {
    const { dir, sha } = repo("merge");
    expect(await publishRecordedForHead(dir, fakeDriver().d, sha)).toBe("");
    recordVerdict(dir, { sha, gate: "full", state: "success", description: "ok" });
    const none = fakeDriver();
    expect(await publishRecordedForHead(dir, none.d, sha)).toContain("posted recorded kit/gate-full success");
    expect(none.posted[0]?.o.context).toBe("kit/gate-full");
    const red = fakeDriver({
      statuses: [{ context: "kit/gate-full", state: "failure", description: "", targetUrl: "" }],
    });
    await publishRecordedForHead(dir, red.d, sha);
    expect(red.posted).toHaveLength(1);
    const green = fakeDriver({
      statuses: [{ context: "kit/gate-full", state: "success", description: "", targetUrl: "" }],
    });
    await publishRecordedForHead(dir, green.d, sha);
    expect(green.posted).toHaveLength(0);
    recordVerdict(dir, { sha, gate: "full", state: "failure", description: "red" });
    await publishRecordedForHead(dir, green.d, sha);
    expect(green.posted).toHaveLength(0);
  });
});

test("kit forge pr merge posts the recorded kit/gate-full of the PR head, then merges", async () => {
  const seen: string[] = [];
  const statuses: Record<string, unknown>[] = [];
  let merged = false;
  let sha = "";
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const p = url.pathname.replace("/api/v1/repos/acme/app", "");
      seen.push(`${req.method} ${p}`);
      const pr = {
        number: 3,
        html_url: `${url.origin}/acme/app/pulls/3`,
        state: merged ? "closed" : "open",
        merged,
        title: "fix: x",
        head: { ref: "fix", sha },
        base: { ref: "main" },
        merge_commit_sha: merged ? "c0ffee" : null,
      };
      if (p === "/pulls/3" && req.method === "GET") return Response.json(pr);
      if (p === `/commits/${sha}/status`)
        return Response.json({ sha, state: statuses.length ? "success" : "", statuses });
      if (p === `/statuses/${sha}` && req.method === "POST") {
        statuses.push((await req.json()) as Record<string, unknown>);
        return Response.json({}, { status: 201 });
      }
      if (p === "/pulls/3/merge" && req.method === "POST") {
        merged = true;
        return new Response("", { status: 200 });
      }
      return Response.json({ message: "not found" }, { status: 404 });
    },
  });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const r = repo("cli", `${base}/acme/app.git`);
    sha = r.sha;
    recordVerdict(r.dir, { sha, gate: "full", state: "success", description: "gate full passed, 12s" });
    const p = Bun.spawn([process.execPath, MAIN, "forge", "pr", "merge", "3", "--squash", "--head-sha", sha], {
      cwd: r.dir,
      env: { ...clean, KIT_FORGE_TOKEN: "tk" } as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    expect({ code, out: out.trim() }).toMatchObject({ code: 0 });
    expect(err).toContain("posted recorded kit/gate-full success");
    expect(statuses).toEqual([
      { state: "success", context: "kit/gate-full", description: "gate full passed, 12s", target_url: "" },
    ]);
    const order = seen.filter((l) => l.startsWith("POST"));
    expect(order).toEqual([`POST /statuses/${sha}`, "POST /pulls/3/merge"]);
  } finally {
    server.stop(true);
  }
});

test("kit forge pr merge: no status, gate cannot pass here -> exit 5 status-checks-missing, no merge call", async () => {
  const seen: string[] = [];
  let sha = "";
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const p = url.pathname.replace("/api/v1/repos/acme/app", "");
      seen.push(`${req.method} ${p}`);
      const pr = {
        number: 4,
        html_url: `${url.origin}/acme/app/pulls/4`,
        state: "open",
        merged: false,
        title: "fix: y",
        head: { ref: "fix", sha },
        base: { ref: "main" },
        merge_commit_sha: null,
      };
      if (p === "/pulls/4" && req.method === "GET") return Response.json(pr);
      if (p === `/commits/${sha}/status`) return Response.json({ sha, state: "", statuses: [] });
      if (p === "/branches/main")
        return Response.json({
          name: "main",
          protected: true,
          enable_status_check: true,
          status_check_contexts: ["kit/gate-full"],
        });
      if (p === "/pulls/4/merge" && req.method === "POST")
        return Response.json({ message: "Not all required status checks successful" }, { status: 405 });
      return Response.json({ message: "not found" }, { status: 404 });
    },
  });
  try {
    const r = repo("cli-nogate", `http://127.0.0.1:${server.port}/acme/app.git`);
    sha = r.sha;
    const run = async (...extra: string[]) => {
      const p = Bun.spawn([process.execPath, MAIN, "forge", "pr", "merge", "4", "--squash", ...extra], {
        cwd: r.dir,
        env: { ...clean, KIT_FORGE_TOKEN: "tk" } as Record<string, string>,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ]);
      return { out: out + err, code };
    };
    // not a Kit product: the gate fails here, so the merge never goes out
    const gated = await run();
    expect(gated.code).toBe(5);
    expect(gated.out).toContain("status-checks-missing: kit gate full failed");
    expect(seen).not.toContain("POST /pulls/4/merge");
    // --no-gate only skips the gate run here: without the proof on the head there is still no merge call
    const refused = await run("--no-gate");
    expect(refused.code).toBe(5);
    expect(refused.out).toContain("status-checks-missing: no merge proof: kit/gate-full is none");
    expect(seen).not.toContain("POST /pulls/4/merge");
  } finally {
    server.stop(true);
  }
});

test("kit forge pr merge: the proof is read back on every path (unprotected base, --no-gate, --repo, unreadable)", async () => {
  const seen: string[] = [];
  let sha = "";
  let statusMode: "none" | "error" | "success" = "none";
  let forgeRefuses = false;
  const bodies: Record<string, unknown>[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const p = url.pathname.replace("/api/v1/repos/acme/app", "");
      seen.push(`${req.method} ${p}`);
      const pr = {
        number: 5,
        html_url: `${url.origin}/acme/app/pulls/5`,
        state: "open",
        merged: false,
        title: "fix: z",
        head: { ref: "fix", sha },
        base: { ref: "main" },
        merge_commit_sha: null,
      };
      if (p === "/pulls/5" && req.method === "GET") return Response.json(pr);
      if (p === `/commits/${sha}/status`) {
        if (statusMode === "error") return Response.json({ message: "boom" }, { status: 500 });
        const statuses = statusMode === "success" ? [{ context: "kit/gate-full", state: "success" }] : [];
        return Response.json({ sha, state: statusMode === "success" ? "success" : "", statuses });
      }
      // an unprotected base: the forge itself would merge anything
      if (p === "/branches/main") return Response.json({ name: "main", protected: false });
      if (p === "/pulls/5/merge" && req.method === "POST") {
        bodies.push((await req.json()) as Record<string, unknown>);
        if (forgeRefuses)
          return Response.json({ message: "Not all required status checks successful" }, { status: 405 });
        return new Response(null, { status: 200 });
      }
      return Response.json({ message: "not found" }, { status: 404 });
    },
  });
  try {
    const origin = `http://127.0.0.1:${server.port}/acme/app.git`;
    const r = repo("cli-proof", origin);
    sha = r.sha;
    const run = async (...extra: string[]) => {
      const p = Bun.spawn([process.execPath, MAIN, "forge", "pr", "merge", "5", "--squash", ...extra], {
        cwd: r.dir,
        env: { ...clean, KIT_FORGE_TOKEN: "tk" } as Record<string, string>,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ]);
      return { out: out + err, code };
    };
    for (const extra of [["--no-gate"], ["--repo", origin], ["--head-sha", sha, "--no-gate"]]) {
      const refused = await run(...extra);
      expect(refused.code).toBe(5);
      expect(refused.out).toContain("no merge proof: kit/gate-full is none");
    }
    statusMode = "error";
    const unreadable = await run("--no-gate");
    expect(unreadable.code).toBe(5);
    expect(unreadable.out).toContain("no merge proof: kit/gate-full is unreadable");
    expect(seen).not.toContain("POST /pulls/5/merge");
    // green on the exact head: merged; a forge refusal still keeps its text and the stable code
    statusMode = "success";
    forgeRefuses = true;
    const raced = await run("--no-gate");
    expect(raced.code).toBe(5);
    expect(raced.out).toMatch(/status-checks-missing: POST .*HTTP 405: Not all required status checks successful/);
    forgeRefuses = false;
    expect((await run("--head-sha", sha)).code).toBe(0);
    expect((await run()).code).toBe(0);
    expect(seen.filter((l) => l === "POST /pulls/5/merge")).toHaveLength(3);
    // the merge names the head the proof was read for, also without --head-sha
    expect(bodies.map((b) => b.head_commit_id)).toEqual([sha, sha, sha]);
  } finally {
    server.stop(true);
  }
});
