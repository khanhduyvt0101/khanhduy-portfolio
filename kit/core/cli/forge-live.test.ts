// Live proof of `kit forge` against a real Forgejo (or Gitea). Skipped unless these are set (never committed):
//   KIT_FORGE_LIVE_URL          web base, e.g. http://127.0.0.1:3000
//   KIT_FORGE_LIVE_ADMIN_TOKEN  creates and deletes a throwaway org + repo
//   KIT_FORGE_LIVE_TOKEN        the bot that pushes, opens, merges, posts statuses and releases (write on the repo)
// Flow: the runner's own openPr/mergePr with the default `kit forge` commands (a bugfix merge on a squash-only repo
// falls back from rebase to squash), statuses, pr list/view, release with an asset, repo info; then cleanup.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prDefaults } from "../autopilot/src/config.ts";
import { mergePr, openPr } from "../autopilot/src/git.ts";
import type { Exec } from "../autopilot/src/types.ts";

const BASE = (process.env.KIT_FORGE_LIVE_URL ?? "").replace(/\/+$/, "");
const ADMIN = process.env.KIT_FORGE_LIVE_ADMIN_TOKEN ?? "";
const BOT = process.env.KIT_FORGE_LIVE_TOKEN ?? "";
const live = Boolean(BASE && ADMIN && BOT);
const MAIN = join(import.meta.dir, "src", "main.ts");
const ORG = `kit-forge-it-${Date.now().toString(36)}`;
const REPO = "throwaway";

// biome-ignore lint/suspicious/noExplicitAny: loose API JSON in a test
type Loose = any;

async function api(
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Loose }> {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: { Authorization: `token ${token}`, "Content-Type": "application/json", Accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = text;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, json };
}

// git and the CLI get the bot token through the environment only (never argv, never a file in the repo).
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env))
  if (v !== undefined && !k.startsWith("GIT_") && !k.startsWith("KIT_FORGE")) env[k] = v;
Object.assign(env, {
  KIT_FORGE_TOKEN: BOT,
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "http.extraHeader",
  GIT_CONFIG_VALUE_0: `Authorization: token ${BOT}`,
});

const exec: Exec = async (cmd, opts) => {
  const p = Bun.spawn(cmd, {
    cwd: opts?.cwd,
    env: { ...env, ...(opts?.env ?? {}) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { code, stdout, stderr };
};
const sh = async (cwd: string, ...cmd: string[]) => {
  const r = await exec(cmd, { cwd });
  if (r.code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")}: ${r.stderr.slice(-300)}`);
  return r.stdout.trim();
};
const kit = (cwd: string, ...args: string[]) => exec([process.execPath, MAIN, "forge", ...args], { cwd });

describe.skipIf(!live)("kit forge on a live Forgejo", () => {
  const tmp = live ? realpathSync(mkdtempSync(join(tmpdir(), "kit-forge-live-"))) : "";
  const dir = join(tmp, "repo");
  let bot = "";
  /** Web base the forge prints in its links (its configured root URL, maybe another name than BASE). */
  let web = "";

  beforeAll(async () => {
    bot = (await api(BOT, "GET", "/user")).json.login;
    expect((await api(ADMIN, "POST", "/orgs", { username: ORG, visibility: "private" })).status).toBe(201);
    const repo = await api(ADMIN, "POST", `/orgs/${ORG}/repos`, {
      name: REPO,
      private: true,
      auto_init: true,
      default_branch: "main",
    });
    expect(repo.status).toBe(201);
    web = String(repo.json.html_url).replace(new RegExp(`/${ORG}/${REPO}$`), "");
    // squash only: a bugfix's rebase merge must fall back to squash through the stable error code
    const edit = await api(ADMIN, "PATCH", `/repos/${ORG}/${REPO}`, {
      allow_rebase: false,
      allow_rebase_explicit: false,
      allow_merge_commits: false,
      allow_squash_merge: true,
    });
    expect(edit.status).toBe(200);
    const collab = await api(ADMIN, "PUT", `/repos/${ORG}/${REPO}/collaborators/${bot}`, { permission: "write" });
    expect(collab.status).toBe(204);
    await sh(tmp, "git", "clone", "-q", `${BASE}/${ORG}/${REPO}.git`, dir);
    await sh(dir, "git", "config", "user.name", "kit-forge-it");
    await sh(dir, "git", "config", "user.email", "it@example.com");
    mkdirSync(join(dir, ".autopilot"));
  }, 60_000);

  afterAll(async () => {
    if (!live) return;
    await api(ADMIN, "DELETE", `/repos/${ORG}/${REPO}`);
    await api(ADMIN, "DELETE", `/orgs/${ORG}`);
    rmSync(tmp, { recursive: true, force: true });
    expect((await api(ADMIN, "GET", `/orgs/${ORG}`)).status).toBe(404);
  }, 60_000);

  test("runner PR open + bugfix merge (rebase refused -> squash), statuses, list/view", async () => {
    const branch = "autopilot/bugfix-it";
    await sh(dir, "git", "checkout", "-q", "-b", branch);
    writeFileSync(join(dir, "fix.txt"), "fixed\n");
    await sh(dir, "git", "add", "fix.txt");
    await sh(dir, "git", "commit", "-q", "-m", "fix: live forge proof");
    const head = await sh(dir, "git", "rev-parse", "HEAD");

    const s = { pr: prDefaults(join(import.meta.dir, "..", "autopilot")), baseBranch: "main" };
    const wt = { dir, branch };
    const job = { id: "bugfix", kind: "bugfix", merge: "auto", gate: "fast" };
    const work = { commits: 1, head, subject: "fix: live forge proof", issues: [] };
    // biome-ignore lint/suspicious/noExplicitAny: minimal Settings/Worktree/Job shapes of the runner
    const url = await openPr(s as any, exec, wt as any, job as any, "run-it", work);
    expect(url).toBe(`${web}/${ORG}/${REPO}/pulls/1`);

    const listed = JSON.parse((await kit(dir, "pr", "list", "--head", branch, "--json")).stdout);
    expect(listed.data.prs.map((p: { url: string }) => p.url)).toEqual([url]);
    const viewed = JSON.parse((await kit(dir, "pr", "view", url, "--json")).stdout).data.pr;
    expect(viewed).toMatchObject({ number: 1, state: "open", head: branch, headSha: head, base: "main" });

    expect((await kit(dir, "status", "set", head, "--state", "pending", "--context", "Validate")).code).toBe(0);
    const set = await kit(
      dir,
      "status",
      "set",
      head,
      "--state",
      "success",
      "--context",
      "Validate",
      "--description",
      "ok",
    );
    expect(set.code).toBe(0);
    expect((await kit(dir, "status", "get", head, "--context", "Validate")).stdout.trim()).toBe("success");
    const combined = JSON.parse((await kit(dir, "status", "get", head, "--json")).stdout).data;
    expect(combined.state).toBe("success");

    // the stable code a squash-only repo gives a rebase merge
    const refused = await kit(dir, "pr", "merge", url, "--rebase", "--delete-branch");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/^merge-style-not-allowed: /);
    // a moved head is refused before any merge
    const pinned = await kit(dir, "pr", "merge", url, "--squash", "--head-sha", "0".repeat(40));
    expect(pinned.stderr).toMatch(/^head-moved: /);

    // biome-ignore lint/suspicious/noExplicitAny: same
    const merged = await mergePr(s as any, exec, wt as any, url, job as any, 300);
    const after = JSON.parse((await kit(dir, "pr", "view", url, "--json")).stdout).data.pr;
    expect(after.state).toBe("merged");
    expect(after.mergeCommit).toBe(merged);
    expect(await sh(dir, "git", "log", "-1", "--format=%s", merged)).toBe("fix: live forge proof (#1)");
    expect((await api(BOT, "GET", `/repos/${ORG}/${REPO}/branches/${encodeURIComponent(branch)}`)).status).toBe(404);
  }, 120_000);

  test("release with an asset, repo info, auth", async () => {
    const sha = await sh(dir, "git", "rev-parse", "origin/main");
    const asset = join(tmp, "app-1.0.0.txt");
    const notes = join(tmp, "notes.md");
    writeFileSync(asset, "artifact\n");
    writeFileSync(notes, "First release.\n");
    const made = await kit(
      dir,
      "release",
      "create",
      "v1.0.0",
      "--target",
      sha,
      "--notes-file",
      notes,
      "--asset",
      asset,
      "--json",
    );
    expect(made.code).toBe(0);
    expect(JSON.parse(made.stdout).data.release.url).toBe(`${web}/${ORG}/${REPO}/releases/tag/v1.0.0`);
    const rel = await api(BOT, "GET", `/repos/${ORG}/${REPO}/releases/tags/v1.0.0`);
    expect(rel.json.body).toBe("First release.\n");
    expect(rel.json.assets.map((a: { name: string }) => a.name)).toEqual(["app-1.0.0.txt"]);
    expect(await sh(dir, "git", "ls-remote", "origin", "refs/tags/v1.0.0")).toStartWith(sha);

    const info = JSON.parse((await kit(dir, "repo", "info", "--json")).stdout).data.info;
    expect(info).toMatchObject({ kind: "forgejo", defaultBranch: "main", private: true, canPush: true });
    const auth = JSON.parse((await kit(dir, "auth", "--json")).stdout).data;
    expect(auth.login).toBe(bot);
    // --repo: a host script acting without a checkout
    const other = await kit(tmp, "repo", "info", "--repo", `${BASE}/${ORG}/${REPO}.git`, "--json");
    expect(JSON.parse(other.stdout).data.info.name).toBe(REPO);
  }, 60_000);
});
