/**
 * `kit forge <area> <action>`: pull requests, commit statuses, releases and repo facts on the repo's git host,
 * through the driver its origin (or `kit.config.ts` `forge`) picks. Drivers and error codes: `../forge/index.ts`.
 * `pr create` prints the PR URL alone (the runner's contract); a failure ends with exit 1 and `<code>: <message>`.
 */
import { resolve } from "node:path";
import { type Args, bool, str } from "../args.ts";
import type { Ctx } from "../ctx.ts";
import { ensureGateStatus, publishRecordedForHead } from "../forge/gate-status.ts";
import {
  ForgeError,
  type MergeStyle,
  type PrInfo,
  type PrState,
  STATUS_STATES,
  type StatusState,
} from "../forge/index.ts";
import { openForge } from "../forge/open.ts";
import { EXIT, fail, ok, type Result } from "../result.ts";

/** Is `context` green on this commit? `none` when the commit has no such status. */
export function requiredStatus(
  combined: { statuses: { context: string; state: string }[] },
  context: string,
): { ok: boolean; state: string } {
  const state = combined.statuses.find((s) => s.context === context)?.state ?? "none";
  return { ok: state === "success", state };
}

const USAGE = [
  "kit forge auth",
  "kit forge pr create --base <b> --head <h> --title <t> (--body-file <f> | --body <text>)",
  "kit forge pr view <url|number>",
  "kit forge pr list [--head <branch>] [--state open|closed|merged|all]",
  "kit forge pr merge <url|number> [--squash|--rebase|--merge] [--delete-branch] [--head-sha <sha>] [--no-gate]",
  "kit forge pr close <url|number> [--comment <text>] [--delete-branch]",
  "kit forge status set <sha> --state success|pending|failure|error --context <c> [--description <d>] [--target-url <u>]",
  "kit forge status get <sha> [--context <c>]",
  "kit forge status require <sha> [--context <c>]",
  "kit forge release create <tag> [--target <sha>] [--title <t>] [--notes-file <f>] [--asset <file>]... [--draft] [--prerelease]",
  "kit forge repo info",
  "kit forge repo protection [--branch <b>]",
];

const KEYS = USAGE.map((u) =>
  u
    .split(" ")
    .slice(2, 4)
    .filter((w) => /^[a-z]+$/.test(w))
    .join(" "),
);

const need = (args: Args, name: string): string => {
  const v = str(args, name);
  if (v === undefined || v === "") throw new ForgeError("usage", `--${name} is required`);
  return v;
};

const prLine = (p: PrInfo) => `${p.url} ${p.state} ${p.head} ${p.headSha.slice(0, 12)}`.trim();

export async function forge(ctx: Ctx): Promise<Result> {
  const { args } = ctx;
  const [area = "", action = "", target] = args.positionals;
  const key = area === "auth" ? "auth" : `${area} ${action}`;
  if (!KEYS.includes(key)) return fail(`usage:\n  ${USAGE.join("\n  ")}`, EXIT.internal, { usage: USAGE });
  try {
    const driver = await openForge({ dir: resolve(str(args, "dir") ?? "."), repoUrl: str(args, "repo") });
    const where = { kind: driver.repo.kind, base: driver.repo.base, owner: driver.repo.owner, repo: driver.repo.name };
    const arg = (what: string) => {
      if (!target) throw new ForgeError("usage", `${key} needs ${what}`);
      return target;
    };
    switch (key) {
      case "auth": {
        const who = await driver.auth(ctx.offline);
        return ok({ ...where, login: who }, `${driver.repo.kind} ${driver.repo.base}: logged in`);
      }
      case "pr create": {
        const bodyFile = str(args, "body-file");
        const url = await driver.prCreate({
          base: need(args, "base"),
          head: need(args, "head"),
          title: need(args, "title"),
          ...(bodyFile !== undefined ? { bodyFile: resolve(bodyFile) } : { body: str(args, "body") ?? "" }),
        });
        return ok({ ...where, url }, url);
      }
      case "pr view": {
        const pr = await driver.prView(arg("a PR URL or number"));
        return ok({ ...where, pr }, JSON.stringify(pr, null, 2));
      }
      case "pr list": {
        const state = (str(args, "state") ?? "open") as PrState | "all";
        if (!["open", "closed", "merged", "all"].includes(state))
          throw new ForgeError("usage", "--state must be open, closed, merged or all");
        const prs = await driver.prList({ head: str(args, "head"), state });
        return ok({ ...where, prs }, prs.map(prLine).join("\n"));
      }
      case "pr merge": {
        const styles = (["squash", "rebase", "merge"] as MergeStyle[]).filter((s) => bool(args, s));
        if (styles.length > 1) throw new ForgeError("usage", "choose one of --squash, --rebase, --merge");
        // Branch protection may require kit/gate-full: publish the gate verdict this machine recorded for the PR
        // head (it ran before the push, when the forge did not have the commit yet). Never on another repo's URL.
        if (!str(args, "repo")) {
          const dir = resolve(str(args, "dir") ?? ".");
          const view = await driver.prView(arg("a PR URL or number")).catch(() => null);
          const head = str(args, "head-sha") || view?.headSha;
          const note = head ? await publishRecordedForHead(dir, driver, head) : "";
          if (note) console.error(`kit forge pr merge: ${note}`);
          // Still no green kit/gate-full where the base requires it: gate the head here (cached), or say why not.
          if (head && !bool(args, "no-gate")) {
            const ensured = await ensureGateStatus(dir, driver, head, view?.base);
            if (ensured) console.error(`kit forge pr merge: ${ensured}`);
          }
        }
        const pr = await driver.prMerge(arg("a PR URL or number"), {
          style: styles[0] ?? "squash",
          deleteBranch: bool(args, "delete-branch"),
          headSha: str(args, "head-sha"),
        });
        return ok({ ...where, pr }, `merged ${pr.url}${pr.mergeCommit ? ` as ${pr.mergeCommit}` : ""}`);
      }
      case "pr close": {
        const pr = await driver.prClose(arg("a PR URL or number"), {
          comment: str(args, "comment"),
          deleteBranch: bool(args, "delete-branch"),
        });
        return ok({ ...where, pr }, `${pr.state} ${pr.url}`);
      }
      case "status set": {
        const state = need(args, "state") as StatusState;
        if (!STATUS_STATES.includes(state))
          throw new ForgeError("usage", `--state must be one of ${STATUS_STATES.join(", ")}`);
        const sha = arg("a commit sha");
        await driver.statusSet(sha, {
          state,
          context: need(args, "context"),
          description: str(args, "description"),
          targetUrl: str(args, "target-url"),
        });
        return ok({ ...where, sha, state, context: str(args, "context") }, `${state} ${str(args, "context")}`);
      }
      case "status get": {
        const combined = await driver.statusGet(arg("a commit sha"));
        const context = str(args, "context");
        if (context) {
          const one = combined.statuses.find((s) => s.context === context);
          const state = one?.state ?? "none";
          return ok({ ...where, sha: combined.sha, context, state, status: one ?? null }, state);
        }
        return ok({ ...where, ...combined }, combined.state);
      }
      case "status require": {
        // The gate for "tag only a green commit": exit 5 unless the context (default kit/gate-full) is success.
        const context = str(args, "context") ?? "kit/gate-full";
        const sha = arg("a commit sha");
        const verdict = requiredStatus(await driver.statusGet(sha), context);
        const data = { ...where, sha, context, state: verdict.state };
        if (verdict.ok) return ok(data, `${context} is success on ${sha}`);
        return fail(`${context} is ${verdict.state} on ${sha}, not success`, EXIT.checks, data, [
          "bun run check:full   (kit checkout) or bun run gate:full (product): posts the status for a clean pushed commit",
        ]);
      }
      case "release create": {
        const notesFile = str(args, "notes-file");
        const assets = (str(args, "asset") ?? "")
          .split("\n")
          .filter(Boolean)
          .map((a) => resolve(a));
        const release = await driver.releaseCreate({
          tag: arg("a tag"),
          target: str(args, "target"),
          title: str(args, "title"),
          notesFile: notesFile ? resolve(notesFile) : undefined,
          notes: str(args, "notes"),
          assets,
          draft: bool(args, "draft"),
          prerelease: bool(args, "prerelease"),
        });
        return ok({ ...where, release }, release.url);
      }
      case "repo info": {
        const info = await driver.repoInfo();
        return ok({ ...where, info }, JSON.stringify(info, null, 2));
      }
      case "repo protection": {
        const branch = str(args, "branch") || (await driver.repoInfo()).defaultBranch || "main";
        const protection = await driver.branchProtection(branch);
        const line = protection.protected
          ? `${branch}: protected, requires ${protection.requiredContexts.join(", ") || "no status"}`
          : `${branch}: not protected`;
        return ok({ ...where, protection }, line);
      }
      default:
        return fail(`usage:\n  ${USAGE.join("\n  ")}`, EXIT.internal, { usage: USAGE });
    }
  } catch (error) {
    if (error instanceof ForgeError) {
      const code =
        error.code === "no-token" || error.code === "auth-failed"
          ? EXIT.login
          : error.code === "status-checks-missing"
            ? EXIT.checks
            : EXIT.internal;
      return fail(error.message, code, { error: error.code });
    }
    throw error;
  }
}
