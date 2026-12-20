/**
 * GitHub driver: shells to the GitHub CLI (`gh`), with the same `pr create` / `pr merge` command lines the runner
 * used before `kit forge`, so a product on GitHub sees no change. Login: whatever `gh` has (`gh auth token`).
 */
import { spawnSync } from "node:child_process";
import {
  type BranchProtection,
  type CombinedStatus,
  type Driver,
  ForgeError,
  type ForgeRepo,
  type PrCreate,
  type PrInfo,
  type PrMerge,
  type PrState,
  type ReleaseCreate,
  type ReleaseInfo,
  type RepoInfo,
  redact,
  type StatusSet,
} from "./index.ts";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type Run = (args: string[]) => RunResult;

export const runGh =
  (cwd: string, env: Record<string, string | undefined> = process.env): Run =>
  (args) => {
    const r = spawnSync("gh", args, {
      cwd,
      env: { ...env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" } as NodeJS.ProcessEnv,
      encoding: "utf8",
      timeout: 600_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT")
      throw new ForgeError("no-token", "gh (GitHub CLI) is not on PATH");
    return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };

const PR_FIELDS = "number,url,state,title,headRefName,headRefOid,baseRefName,mergeCommit";

interface GhPr {
  number: number;
  url: string;
  state: string;
  title: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  mergeCommit?: { oid?: string } | null;
}

const toPr = (p: GhPr): PrInfo => ({
  number: p.number,
  url: p.url,
  state: p.state.toLowerCase() as PrState,
  title: p.title,
  head: p.headRefName,
  headSha: p.headRefOid,
  base: p.baseRefName,
  mergeCommit: p.mergeCommit?.oid ?? null,
});

/** Maps gh's prose to a stable code; the original text stays in the message (old matchers keep working). */
function classify(text: string): ForgeError {
  const t = text.trim();
  // "Required status check "kit/gate-full" is expected" / "... is failing": protection, not the merge style.
  if (/required status checks?|status checks? (?:are|is) (?:expected|pending|failing)/i.test(t))
    return new ForgeError("status-checks-missing", t);
  if (/merges? (?:are|is) not allowed|merge method .*not allowed/i.test(t))
    return new ForgeError("merge-style-not-allowed", t);
  if (/head branch was modified|head commit.*(?:does not match|changed)|match-head-commit/i.test(t))
    return new ForgeError("head-moved", t);
  if (/not mergeable|merge conflict|is not mergeable/i.test(t)) return new ForgeError("not-mergeable", t);
  if (/could not resolve|not found|no pull requests? found|HTTP 404/i.test(t)) return new ForgeError("not-found", t);
  if (/gh auth login|authentication|HTTP 401|bad credentials/i.test(t)) return new ForgeError("auth-failed", t);
  return new ForgeError("forge-error", t || "gh failed");
}

export class GitHubDriver implements Driver {
  constructor(
    readonly repo: ForgeRepo,
    private readonly run: Run,
    /** `--repo` given: pass `-R owner/name` to PR commands too (otherwise gh reads the checkout, as before). */
    private readonly explicit = false,
  ) {}

  private slug(): string {
    return `${this.repo.owner}/${this.repo.name}`;
  }

  private gh(args: string[]): string {
    const r = this.run(args);
    if (r.code !== 0) throw classify(redact(r.stderr || r.stdout));
    return r.stdout;
  }

  private json<T>(args: string[]): T {
    const out = this.gh(args);
    try {
      return JSON.parse(out) as T;
    } catch {
      throw new ForgeError("forge-error", `gh printed no JSON: ${out.slice(0, 200)}`);
    }
  }

  private r(): string[] {
    return this.explicit ? ["-R", this.slug()] : [];
  }

  async auth(): Promise<string> {
    const r = this.run(["auth", "token"]);
    if (r.code !== 0 || !r.stdout.trim())
      throw new ForgeError("no-token", "gh has no login for this user (gh auth status)");
    return "gh";
  }

  async prCreate(o: PrCreate): Promise<string> {
    const body = o.bodyFile !== undefined ? ["--body-file", o.bodyFile] : ["--body", o.body ?? ""];
    const out = this.gh(["pr", "create", ...this.r(), "--base", o.base, "--head", o.head, "--title", o.title, ...body]);
    const m = /https?:\/\/\S+/.exec(out);
    if (!m) throw new ForgeError("forge-error", `gh pr create printed no URL: ${out.slice(0, 200)}`);
    return m[0];
  }

  async prView(ref: string): Promise<PrInfo> {
    return toPr(this.json<GhPr>(["pr", "view", ref, ...this.r(), "--json", PR_FIELDS]));
  }

  async prList(o: { head?: string; state: PrState | "all" }): Promise<PrInfo[]> {
    const head = o.head ? ["--head", o.head] : [];
    const list = this.json<GhPr[]>([
      "pr",
      "list",
      "-R",
      this.slug(),
      ...head,
      "--state",
      o.state,
      "--limit",
      "100",
      "--json",
      PR_FIELDS,
    ]);
    return list.map(toPr);
  }

  async prMerge(ref: string, o: PrMerge): Promise<PrInfo> {
    const args = ["pr", "merge", ref, ...this.r(), `--${o.style}`];
    if (o.deleteBranch) args.push("--delete-branch");
    if (o.headSha) args.push("--match-head-commit", o.headSha);
    const r = this.run(args);
    if (r.code !== 0) {
      // gh merges on the forge first, then updates the local base branch; from a linked worktree whose base is checked
      // out elsewhere that local step fails ("main is already used by worktree") after a good merge. The forge decides.
      const err = classify(redact(r.stderr || r.stdout));
      const after = await this.prView(ref).catch(() => null);
      if (!after || after.state !== "merged" || (o.headSha && after.headSha && after.headSha !== o.headSha)) throw err;
      if (o.deleteBranch && after.head)
        this.run(["api", "-X", "DELETE", `repos/${this.slug()}/git/refs/heads/${after.head}`]);
      return after;
    }
    // gh reports success by its exit code; reading the PR again is best effort (a read failure is no merge failure).
    try {
      return await this.prView(ref);
    } catch {
      return { number: 0, url: ref, state: "merged", title: "", head: "", headSha: "", base: "", mergeCommit: null };
    }
  }

  async prClose(ref: string, o: { comment?: string; deleteBranch?: boolean }): Promise<PrInfo> {
    const before = await this.prView(ref);
    if (before.state !== "open") return before;
    const args = ["pr", "close", ref, ...this.r()];
    if (o.comment) args.push("--comment", o.comment);
    if (o.deleteBranch) args.push("--delete-branch");
    this.gh(args);
    return { ...before, state: "closed" };
  }

  async statusSet(sha: string, o: StatusSet): Promise<void> {
    const f = (k: string, v?: string) => (v === undefined ? [] : ["-f", `${k}=${v}`]);
    this.gh([
      "api",
      "-X",
      "POST",
      `repos/${this.slug()}/statuses/${sha}`,
      ...f("state", o.state),
      ...f("context", o.context),
      ...f("description", o.description),
      ...f("target_url", o.targetUrl),
    ]);
  }

  async statusGet(sha: string): Promise<CombinedStatus> {
    const j = this.json<{
      sha?: string;
      state?: string;
      statuses?: { context: string; state: string; description?: string; target_url?: string }[];
    }>(["api", `repos/${this.slug()}/commits/${sha}/status`]);
    const statuses = (j.statuses ?? []).map((s) => ({
      context: s.context,
      state: s.state,
      description: s.description ?? "",
      targetUrl: s.target_url ?? "",
    }));
    return {
      sha: j.sha ?? sha,
      state: statuses.length ? ((j.state ?? "pending") as CombinedStatus["state"]) : "none",
      statuses,
    };
  }

  async releaseCreate(o: ReleaseCreate): Promise<ReleaseInfo> {
    const args = ["release", "create", o.tag, ...o.assets, "-R", this.slug()];
    if (o.target) args.push("--target", o.target);
    if (o.title) args.push("--title", o.title);
    if (o.notesFile) args.push("--notes-file", o.notesFile);
    else args.push("--notes", o.notes ?? "");
    if (o.draft) args.push("--draft");
    if (o.prerelease) args.push("--prerelease");
    const out = this.gh(args);
    const url = /https?:\/\/\S+/.exec(out)?.[0] ?? `${this.repo.base}/${this.slug()}/releases/tag/${o.tag}`;
    return { tag: o.tag, url, assets: o.assets.map((a) => a.split("/").pop() ?? a) };
  }

  async repoInfo(): Promise<RepoInfo> {
    const j = this.json<{
      url: string;
      name: string;
      owner: { login: string };
      defaultBranchRef?: { name?: string } | null;
      isPrivate: boolean;
      viewerPermission?: string;
    }>(["repo", "view", this.slug(), "--json", "url,name,owner,defaultBranchRef,isPrivate,viewerPermission"]);
    const perm = j.viewerPermission;
    return {
      kind: "github",
      url: j.url,
      owner: j.owner.login,
      name: j.name,
      defaultBranch: j.defaultBranchRef?.name ?? "",
      private: j.isPrivate,
      canPush: perm ? ["ADMIN", "MAINTAIN", "WRITE"].includes(perm) : null,
    };
  }

  async branchProtection(branch: string): Promise<BranchProtection> {
    const j = this.json<{
      protected?: boolean;
      protection?: { required_status_checks?: { contexts?: string[]; checks?: { context: string }[] } };
    }>(["api", `repos/${this.slug()}/branches/${encodeURIComponent(branch)}`]);
    const checks = j.protection?.required_status_checks;
    const contexts = [...(checks?.contexts ?? []), ...(checks?.checks ?? []).map((c) => c.context)];
    return { branch, protected: Boolean(j.protected), requiredContexts: j.protected ? [...new Set(contexts)] : [] };
  }
}
