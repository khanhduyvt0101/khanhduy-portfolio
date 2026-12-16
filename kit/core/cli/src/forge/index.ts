/**
 * `kit forge`: one git-host interface for pull requests, commit statuses, releases and repo facts, so the runner,
 * the release preflight and host scripts never name a vendor CLI. Two drivers: `github` (shells to the GitHub CLI,
 * the commands the runner used before) and `forgejo` (REST `/api/v1`, also Gitea). The driver is picked per repo:
 * `kit.config.ts` `forge.kind`, else the origin host (`github.com` = github, any other host = forgejo).
 * Callers match the stable error codes below, never a host's prose.
 */
import { spawnSync } from "node:child_process";

export type ForgeKind = "github" | "forgejo";
export const FORGE_KINDS: readonly ForgeKind[] = ["github", "forgejo"];

export type ForgeErrorCode =
  | "usage"
  | "no-remote"
  | "no-token"
  | "auth-failed"
  | "not-found"
  | "merge-style-not-allowed"
  /** Branch protection refused the merge: a required commit status (e.g. `kit/gate-full`) is missing or not green. */
  | "status-checks-missing"
  | "head-moved"
  | "not-mergeable"
  | "forge-error";

/** An error with a stable code; the message never carries a token. */
export class ForgeError extends Error {
  readonly code: ForgeErrorCode;
  constructor(code: ForgeErrorCode, message: string) {
    super(`${code}: ${redact(message)}`);
    this.code = code;
  }
}

/** Strips URL userinfo and token-looking values from text that may reach a log. */
export function redact(text: string): string {
  return text
    .replace(/\/\/[^/@\s]+@/g, "//***@")
    .replace(/\bauthorization\s*[:=]\s*(?:(?:token|bearer|basic)\s+)?[^\s"',}]+/gi, "authorization: ***")
    .replace(/\b(token|authorization|password)([=:]\s*|\s+)[^\s"',}]+/gi, "$1$2***")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "***");
}

const FIXES_LINE = /^\s*Fixes:\s*([A-Za-z][A-Za-z0-9]*-\d+(?:\s*,\s*[A-Za-z][A-Za-z0-9]*-\d+)*)\s*$/gim;

/**
 * `Fixes: <ISSUE-ID>` trailer lines of commit messages / a PR body, one per issue in first-seen order. A squash merge
 * writes them into its message so the release that ships it still knows which issues it fixes.
 */
export function fixesTrailers(texts: string[]): string[] {
  const ids = new Set<string>();
  for (const text of texts)
    for (const m of text.matchAll(FIXES_LINE))
      for (const id of (m[1] ?? "").split(",")) if (id.trim()) ids.add(id.trim().toUpperCase());
  return [...ids].map((id) => `Fixes: ${id}`);
}

export interface ForgeRepo {
  kind: ForgeKind;
  /** Web base of the forge, no trailing slash, e.g. `https://github.com` or `https://git.example.com`. */
  base: string;
  owner: string;
  name: string;
}

export type PrState = "open" | "closed" | "merged";
export interface PrInfo {
  number: number;
  url: string;
  state: PrState;
  title: string;
  head: string;
  headSha: string;
  base: string;
  mergeCommit: string | null;
}

export type StatusState = "success" | "pending" | "failure" | "error";
export const STATUS_STATES: readonly StatusState[] = ["success", "pending", "failure", "error"];
export interface StatusInfo {
  context: string;
  state: string;
  description: string;
  targetUrl: string;
}
export interface CombinedStatus {
  sha: string;
  /** `none` when the commit has no status at all. */
  state: StatusState | "none";
  statuses: StatusInfo[];
}

export interface RepoInfo {
  kind: ForgeKind;
  url: string;
  owner: string;
  name: string;
  defaultBranch: string;
  private: boolean;
  canPush: boolean | null;
}

/** Branch protection as any account that can read the repo sees it (no admin token needed). */
export interface BranchProtection {
  branch: string;
  protected: boolean;
  /** Status contexts a merge into the branch requires (empty when status checks are off). */
  requiredContexts: string[];
}

export interface ReleaseInfo {
  tag: string;
  url: string;
  assets: string[];
}

export type MergeStyle = "squash" | "rebase" | "merge";

export interface PrCreate {
  base: string;
  head: string;
  title: string;
  body?: string;
  bodyFile?: string;
}
export interface PrMerge {
  style: MergeStyle;
  deleteBranch: boolean;
  /** Refuse when the PR head is no longer this commit (`head-moved`). */
  headSha?: string;
}
export interface StatusSet {
  state: StatusState;
  context: string;
  description?: string;
  targetUrl?: string;
}
export interface ReleaseCreate {
  tag: string;
  target?: string;
  title?: string;
  notes?: string;
  notesFile?: string;
  assets: string[];
  draft: boolean;
  prerelease: boolean;
}

export interface Driver {
  readonly repo: ForgeRepo;
  /** Resolves when a login is present (and, online, accepted); throws `no-token` / `auth-failed`. */
  auth(offline?: boolean): Promise<string>;
  prCreate(o: PrCreate): Promise<string>;
  prView(ref: string): Promise<PrInfo>;
  prList(o: { head?: string; state: PrState | "all" }): Promise<PrInfo[]>;
  prMerge(ref: string, o: PrMerge): Promise<PrInfo>;
  /** Close an open PR without merging (a comment first, the branch deleted when asked); a merged/closed one as is. */
  prClose(ref: string, o: { comment?: string; deleteBranch?: boolean }): Promise<PrInfo>;
  statusSet(sha: string, o: StatusSet): Promise<void>;
  statusGet(sha: string): Promise<CombinedStatus>;
  releaseCreate(o: ReleaseCreate): Promise<ReleaseInfo>;
  repoInfo(): Promise<RepoInfo>;
  branchProtection(branch: string): Promise<BranchProtection>;
}

/** `kit.config.ts` `forge`: both optional; `url` is the web base for a forge on its own host or a sub-path. */
export interface ForgeConfig {
  kind?: ForgeKind;
  url?: string;
  requiredStatus?: string | false;
}

interface ParsedRemote {
  scheme: string;
  host: string;
  /** Host with an explicit port, as written. */
  hostPort: string;
  segments: string[];
}

/** `https://[user@]host[:port]/a/b(.git)`, `ssh://git@host[:port]/a/b`, `git@host:a/b`. Null for local paths. */
export function parseRemote(remote: string): ParsedRemote | null {
  const url = remote.trim();
  const clean = (path: string) =>
    path
      .replace(/\.git\/?$/, "")
      .split("/")
      .filter(Boolean);
  const full = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?([^/:]+)(?::(\d+))?(\/.*)?$/i.exec(url);
  if (full) {
    const [, scheme = "", host = "", port, path = ""] = full;
    if (scheme === "file") return null;
    return { scheme: scheme.toLowerCase(), host, hostPort: port ? `${host}:${port}` : host, segments: clean(path) };
  }
  const scp = /^(?:[^@/]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(url);
  if (scp && !url.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(url)) {
    const [, host = "", path = ""] = scp;
    return { scheme: "ssh", host, hostPort: host, segments: clean(path) };
  }
  return null;
}

/**
 * The repo a forge command acts on. Order: `KIT_FORGE` / `KIT_FORGE_URL` (this machine, e.g. a private network
 * name), then `kit.config.ts` `forge`, then the remote URL itself. A remote over ssh gets an `https://<host>` base.
 */
export function resolveRepo(
  remote: string,
  config: ForgeConfig = {},
  env: Record<string, string | undefined> = process.env,
): ForgeRepo {
  const parsed = parseRemote(remote);
  if (!parsed) throw new ForgeError("no-remote", `not a forge URL: ${remote || "(empty)"}`);
  const envKind = env.KIT_FORGE as ForgeKind | undefined;
  if (envKind && !FORGE_KINDS.includes(envKind))
    throw new ForgeError("usage", `KIT_FORGE must be one of ${FORGE_KINDS.join(", ")}`);
  const kind: ForgeKind = envKind ?? config.kind ?? (parsed.host === "github.com" ? "github" : "forgejo");
  const configured = (env.KIT_FORGE_URL || config.url || "").replace(/\/+$/, "");
  const web = parsed.scheme === "http" || parsed.scheme === "https";
  const base =
    configured ||
    (kind === "github" && parsed.host === "github.com"
      ? "https://github.com"
      : web
        ? `${parsed.scheme}://${parsed.hostPort}`
        : `https://${parsed.host}`);
  let segments = parsed.segments;
  // A forge served under a sub-path (https://host/git/owner/repo): drop the base path from the remote path.
  const basePath = new URL(base).pathname.split("/").filter(Boolean);
  if (web && basePath.length && basePath.every((s, i) => segments[i] === s)) segments = segments.slice(basePath.length);
  const [owner, name] = segments.slice(-2);
  if (!owner || !name) throw new ForgeError("no-remote", `no owner/repo in ${redact(remote)}`);
  return { kind, base, owner, name };
}

/** Owner, repo and number of a PR URL (`/pull/<n>` on GitHub, `/pulls/<n>` on Forgejo), or a bare number. */
export function parsePrRef(ref: string): { owner?: string; name?: string; number: number } {
  if (/^#?\d+$/.test(ref)) return { number: Number(ref.replace("#", "")) };
  const m = /\/([^/]+)\/([^/]+)\/pulls?\/(\d+)\/?(?:[?#].*)?$/.exec(ref);
  if (!m) throw new ForgeError("usage", `not a pull request URL or number: ${ref}`);
  return { owner: m[1], name: m[2], number: Number(m[3]) };
}

/** Forge token for a Forgejo repo: `KIT_FORGE_TOKEN`, `FORGEJO_TOKEN`, else the git credential for its URL. */
export function forgeToken(base: string, env: Record<string, string | undefined> = process.env): string | null {
  const fromEnv = env.KIT_FORGE_TOKEN || env.FORGEJO_TOKEN;
  if (fromEnv) return fromEnv.trim();
  const url = new URL(base);
  const r = spawnSync("git", ["credential", "fill"], {
    input: `protocol=${url.protocol.replace(":", "")}\nhost=${url.host}\n\n`,
    env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" } as NodeJS.ProcessEnv,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (r.status !== 0) return null;
  const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith("password="));
  return line ? line.slice("password=".length).trim() || null : null;
}
