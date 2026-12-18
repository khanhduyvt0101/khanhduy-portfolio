/**
 * Forgejo driver (also Gitea): REST `/api/v1` over fetch, no CLI. Token: `KIT_FORGE_TOKEN` / `FORGEJO_TOKEN`, else the
 * git credential stored for the forge URL (one secret for push and API). The token is sent only as a header and
 * never appears in an error.
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import {
  type BranchProtection,
  type CombinedStatus,
  type Driver,
  ForgeError,
  type ForgeRepo,
  fixesTrailers,
  type MergeStyle,
  type PrCreate,
  type PrInfo,
  type PrMerge,
  type PrState,
  parsePrRef,
  type ReleaseCreate,
  type ReleaseInfo,
  type RepoInfo,
  redact,
  type StatusSet,
} from "./index.ts";

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

interface ApiPr {
  number: number;
  html_url: string;
  state: string;
  merged?: boolean;
  title: string;
  body?: string | null;
  head?: { ref?: string; sha?: string };
  base?: { ref?: string };
  merge_commit_sha?: string | null;
}

const toPr = (p: ApiPr | null | undefined): PrInfo => {
  // The API can answer 200 with `null` or a non-PR body (proxy page, odd versions): a clear error, not a TypeError.
  if (!p || typeof p !== "object" || typeof p.number !== "number")
    throw new ForgeError("forge-error", `the forge returned no pull request (got ${p === null ? "null" : typeof p})`);
  return toPrInfo(p);
};

const toPrInfo = (p: ApiPr): PrInfo => ({
  number: p.number,
  url: p.html_url,
  state: p.merged ? "merged" : (p.state as PrState),
  title: p.title,
  head: p.head?.ref ?? "",
  headSha: p.head?.sha ?? "",
  base: p.base?.ref ?? "",
  mergeCommit: p.merged ? (p.merge_commit_sha ?? null) : null,
});

const MERGE_DO: Record<MergeStyle, string> = { squash: "squash", rebase: "rebase", merge: "merge" };
const TIMEOUT_MS = 60_000;

export class ForgejoDriver implements Driver {
  constructor(
    readonly repo: ForgeRepo,
    private readonly token: string | null,
    private readonly fetchFn: Fetch = fetch,
  ) {}

  private path(rest = ""): string {
    return `/repos/${encodeURIComponent(this.repo.owner)}/${encodeURIComponent(this.repo.name)}${rest}`;
  }

  private async call<T>(method: string, path: string, body?: unknown, form?: FormData): Promise<T> {
    if (!this.token)
      throw new ForgeError(
        "no-token",
        `no token for ${this.repo.base}: set KIT_FORGE_TOKEN (or FORGEJO_TOKEN), or store a git credential for it`,
      );
    const headers: Record<string, string> = { Authorization: `token ${this.token}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await this.fetchFn(`${this.repo.base}/api/v1${path}`, {
        method,
        headers,
        body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new ForgeError("forge-error", `${method} ${path}: ${(error as Error).message}`);
    }
    const text = await res.text();
    if (!res.ok) throw classify(res.status, method, path, text);
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  async auth(offline = false): Promise<string> {
    if (!this.token)
      throw new ForgeError("no-token", `no token for ${this.repo.base}: set KIT_FORGE_TOKEN or store a git credential`);
    if (offline) return "token";
    const user = await this.call<{ login?: string }>("GET", "/user");
    return user?.login ?? "token";
  }

  private number(ref: string): number {
    const p = parsePrRef(ref);
    if (p.owner && (p.owner !== this.repo.owner || p.name !== this.repo.name))
      throw new ForgeError("usage", `${ref} is not a pull request of ${this.repo.owner}/${this.repo.name}`);
    return p.number;
  }

  async prCreate(o: PrCreate): Promise<string> {
    const body = o.bodyFile !== undefined ? readFileSync(o.bodyFile, "utf8") : (o.body ?? "");
    const pr = await this.call<ApiPr>("POST", this.path("/pulls"), {
      base: o.base,
      head: o.head,
      title: o.title,
      body,
    });
    return pr.html_url;
  }

  async prView(ref: string): Promise<PrInfo> {
    return toPr(await this.call<ApiPr>("GET", this.path(`/pulls/${this.number(ref)}`)));
  }

  async prList(o: { head?: string; state: PrState | "all" }): Promise<PrInfo[]> {
    const state = o.state === "merged" ? "closed" : o.state;
    const out: PrInfo[] = [];
    for (let page = 1; page <= 20; page++) {
      const list = await this.call<ApiPr[]>("GET", this.path(`/pulls?state=${state}&limit=50&page=${page}`));
      for (const p of list ?? []) {
        const pr = toPr(p);
        if (o.head && pr.head !== o.head) continue;
        if (o.state === "merged" && pr.state !== "merged") continue;
        if (o.state === "closed" && pr.state !== "closed") continue;
        out.push(pr);
      }
      if (!list || list.length < 50) break;
    }
    return out;
  }

  async prMerge(ref: string, o: PrMerge): Promise<PrInfo> {
    const n = this.number(ref);
    const raw = await this.call<ApiPr>("GET", this.path(`/pulls/${n}`));
    const before = toPr(raw);
    if (before.state === "merged") return before;
    if (o.headSha && before.headSha && before.headSha !== o.headSha)
      throw new ForgeError("head-moved", `pull request head is ${before.headSha}, expected ${o.headSha}`);
    // Forgejo's squash message is the title alone: the branch's `Fixes:` trailers (and the PR body's) would be lost,
    // and the release that ships the squash could not tell which issues it closes.
    const trailers = o.style === "squash" ? fixesTrailers([raw.body ?? "", ...(await this.prMessages(n))]) : [];
    const body: Record<string, unknown> = {
      Do: MERGE_DO[o.style],
      delete_branch_after_merge: o.deleteBranch,
      // Squash subject as GitHub writes it: "<title> (#<n>)".
      ...(o.style === "squash" ? { MergeTitleField: `${before.title} (#${n})` } : {}),
      ...(trailers.length ? { MergeMessageField: trailers.join("\n") } : {}),
      ...(o.headSha ? { head_commit_id: o.headSha } : {}),
    };
    await this.call("POST", this.path(`/pulls/${n}/merge`), body);
    const after = toPr(await this.call<ApiPr>("GET", this.path(`/pulls/${n}`)));
    if (o.deleteBranch && before.head) await this.deleteBranch(before.head);
    return after;
  }

  async prClose(ref: string, o: { comment?: string; deleteBranch?: boolean }): Promise<PrInfo> {
    const n = this.number(ref);
    const before = toPr(await this.call<ApiPr>("GET", this.path(`/pulls/${n}`)));
    if (before.state !== "open") return before;
    if (o.comment) await this.call("POST", this.path(`/issues/${n}/comments`), { body: o.comment });
    const after = toPr(await this.call<ApiPr>("PATCH", this.path(`/pulls/${n}`), { state: "closed" }));
    // only this repository's branch, and only while it is still at the PR's head (never a moved or reused one)
    if (o.deleteBranch && before.head && after.state === "closed") {
      const b = await this.call<{ commit?: { id?: string } }>(
        "GET",
        this.path(`/branches/${encodeURIComponent(before.head)}`),
      ).catch(() => null);
      if (b?.commit?.id && b.commit.id === before.headSha) await this.deleteBranch(before.head);
    }
    return after;
  }

  /** Commit messages of a PR's branch; empty when the forge cannot list them (the merge goes on without them). */
  private async prMessages(n: number): Promise<string[]> {
    try {
      const list = await this.call<{ commit?: { message?: string } }[]>(
        "GET",
        this.path(`/pulls/${n}/commits?limit=50`),
      );
      return (list ?? []).map((c) => c.commit?.message ?? "");
    } catch {
      return [];
    }
  }

  /**
   * Deletes the merged head branch if the forge kept it (older servers ignore `delete_branch_after_merge`). Best
   * effort: the merge already happened, so a failed cleanup is no merge failure.
   */
  private async deleteBranch(branch: string): Promise<void> {
    const path = this.path(`/branches/${encodeURIComponent(branch)}`);
    try {
      await this.call("GET", path);
    } catch {
      return; // already gone (or unreadable): nothing to clean up
    }
    try {
      await this.call("DELETE", path);
    } catch {}
  }

  async statusSet(sha: string, o: StatusSet): Promise<void> {
    await this.call("POST", this.path(`/statuses/${sha}`), {
      state: o.state,
      context: o.context,
      description: o.description ?? "",
      target_url: o.targetUrl ?? "",
    });
  }

  async statusGet(sha: string): Promise<CombinedStatus> {
    const j = await this.call<{
      sha?: string;
      state?: string;
      statuses?: { context: string; status?: string; state?: string; description?: string; target_url?: string }[];
    }>("GET", this.path(`/commits/${sha}/status`));
    const statuses = (j?.statuses ?? []).map((s) => ({
      context: s.context,
      state: s.status ?? s.state ?? "",
      description: s.description ?? "",
      targetUrl: s.target_url ?? "",
    }));
    return {
      sha: j?.sha ?? sha,
      state: statuses.length ? ((j?.state || "pending") as CombinedStatus["state"]) : "none",
      statuses,
    };
  }

  async releaseCreate(o: ReleaseCreate): Promise<ReleaseInfo> {
    const notes = o.notesFile ? readFileSync(o.notesFile, "utf8") : (o.notes ?? "");
    const rel = await this.call<{ id: number; html_url: string }>("POST", this.path("/releases"), {
      tag_name: o.tag,
      target_commitish: o.target ?? "",
      name: o.title ?? o.tag,
      body: notes,
      draft: o.draft,
      prerelease: o.prerelease,
    });
    const assets: string[] = [];
    for (const file of o.assets) {
      const name = basename(file);
      const form = new FormData();
      form.append("attachment", new Blob([readFileSync(file)]), name);
      const a = await this.call<{ browser_download_url?: string }>(
        "POST",
        this.path(`/releases/${rel.id}/assets?name=${encodeURIComponent(name)}`),
        undefined,
        form,
      );
      assets.push(a?.browser_download_url ?? name);
    }
    return { tag: o.tag, url: rel.html_url, assets };
  }

  async repoInfo(): Promise<RepoInfo> {
    const j = await this.call<{
      html_url: string;
      name: string;
      owner?: { login?: string };
      default_branch?: string;
      private?: boolean;
      permissions?: { push?: boolean };
    }>("GET", this.path());
    return {
      kind: "forgejo",
      url: j.html_url,
      owner: j.owner?.login ?? this.repo.owner,
      name: j.name,
      defaultBranch: j.default_branch ?? "",
      private: Boolean(j.private),
      canPush: j.permissions?.push ?? null,
    };
  }

  /** `GET /branches/<b>` carries the effective rule and is readable with a write-scoped bot token (the
   * `branch_protections` list needs repo admin). */
  async branchProtection(branch: string): Promise<BranchProtection> {
    const j = await this.call<{ protected?: boolean; enable_status_check?: boolean; status_check_contexts?: string[] }>(
      "GET",
      this.path(`/branches/${encodeURIComponent(branch)}`),
    );
    return {
      branch,
      protected: Boolean(j?.protected),
      requiredContexts: j?.protected && j.enable_status_check ? [...(j.status_check_contexts ?? [])] : [],
    };
  }
}

export const REQUIRED_CHECKS =
  /required status checks?|status checks? (?:are|is) (?:required|expected|pending|failing)/i;

function classify(status: number, method: string, path: string, text: string): ForgeError {
  let message = text.trim();
  try {
    const j = JSON.parse(text) as { message?: string; errors?: string[] };
    message = [j.message, ...(j.errors ?? [])].filter(Boolean).join("; ") || message;
  } catch {}
  const what = `${method} ${path.replace(/\?.*$/, "")}: HTTP ${status}: ${redact(message).slice(0, 300)}`;
  if (status === 401) return new ForgeError("auth-failed", what);
  if (status === 403) return new ForgeError("auth-failed", what);
  if (status === 404) return new ForgeError("not-found", what);
  if (/merge\/?$/.test(path.replace(/\?.*$/, ""))) {
    // Forgejo/Gitea answer a protected-branch refusal with HTTP 405 too: "Not all required status checks successful".
    if (REQUIRED_CHECKS.test(message)) return new ForgeError("status-checks-missing", what);
    if (/not allowed|merge style|allowed merge/i.test(message)) return new ForgeError("merge-style-not-allowed", what);
    if (status === 409 || /head.*(?:changed|out of date|does not match)/i.test(message))
      return new ForgeError("head-moved", what);
    return new ForgeError("not-mergeable", what);
  }
  return new ForgeError("forge-error", what);
}
