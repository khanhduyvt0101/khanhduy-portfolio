/**
 * Gate results as a commit status on the git host (`kit/gate-<gate>`, e.g. `kit/gate-full`), so branch protection
 * can require a green gate on the exact head without any hosted CI: the gate still runs on the user's machines (or
 * its build queue) and only its verdict goes to the forge. Forge-neutral (GitHub and Forgejo drivers) and best
 * effort: no forge, no token or a commit the forge does not have yet is a warning, never a failed gate.
 *
 * A gate that ran on a clean committed tree records its verdict for that commit in the git common dir (shared by
 * linked worktrees). It is published at once when the commit is already pushed; otherwise `kit forge pr merge`
 * publishes the recorded verdict for the PR head before merging, so "gate, push, open PR, merge" needs no second run.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../git.ts";
import type { Driver, StatusState } from "./index.ts";
import { ForgeError } from "./index.ts";
import { openForge } from "./open.ts";

export const gateContext = (gate: string) => `kit/gate-${gate}`;

export interface GateVerdict {
  sha: string;
  gate: string;
  state: StatusState;
  description: string;
  targetUrl?: string;
  at?: string;
}

export interface PublishOutcome {
  posted: boolean;
  /** Why nothing was posted (no remote, no token, commit not pushed, ...); empty when posted. */
  reason: string;
}

const MAX_RECORDS = 200;
/** GitHub caps a status description at 140 characters; Forgejo stores more but shows one line. */
export const describe = (text: string) => (text.length > 140 ? `${text.slice(0, 137)}...` : text);

/**
 * Whether this run's result should go to the forge. `full` by default; any gate with `--status`; never with
 * `--no-status` / `KIT_GATE_STATUS=0`, and never inside an offloaded job or a build-queue job (no forge login
 * there; the calling machine publishes the result).
 */
export function wantsStatus(
  gate: string,
  flags: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (flags["no-status"] === true || env.KIT_GATE_STATUS === "0") return false;
  if (env.KIT_GATE_OFFLOADED || env.BUILDQ_JOB) return false;
  return gate === "full" || flags.status === true || env.KIT_GATE_STATUS === "1";
}

/**
 * HEAD when the working tree is exactly the commit (no change, no untracked file that is not ignored), else null.
 * Files a gate step itself rewrote in an earlier run (generated types, lockfile refreshes: `recordGateWrites`) and
 * that nobody touched since do not count: this gate regenerates them from HEAD's inputs again, exactly as on a fresh
 * checkout. Without that, the first gate dirtied the tree and every later run of the same head posted no status
 * (2026-12-09: a product's type-generator step rewrote two tracked .d.ts files; the re-run after a Mac timeout
 * passed and posted nothing, and the protected merge was refused).
 */
export function cleanHead(root: string): string | null {
  const head = git(["rev-parse", "HEAD"], root);
  if (!head.ok || !/^[0-9a-f]{40,64}$/.test(head.out)) return null;
  const dirty = dirtyPaths(root);
  if (dirty === null) return null;
  if (dirty.length === 0) return head.out;
  const written = readGateWrites(root, head.out);
  return dirty.every((path) => written[path] !== undefined && written[path] === fileHash(root, path)) ? head.out : null;
}

/** Changed tracked files (staged or not, deleted too) plus untracked files that are not ignored; null = not a repo. */
export function dirtyPaths(root: string): string[] | null {
  const tracked = git(["diff", "--name-only", "--no-renames", "HEAD", "--"], root);
  const untracked = git(["ls-files", "--others", "--exclude-standard", "--full-name"], root);
  if (!tracked.ok || !untracked.ok) return null;
  return [...new Set([...tracked.out.split("\n"), ...untracked.out.split("\n")].filter(Boolean))].sort();
}

/** Content id of a repo-relative path now (`-` when it does not exist). */
function fileHash(root: string, path: string): string {
  const top = git(["rev-parse", "--show-toplevel"], root);
  const abs = join(top.ok ? top.out : root, path);
  if (!existsSync(abs)) return "-";
  const h = git(["hash-object", "--", abs], root);
  return h.ok ? h.out : "?";
}

const writesFile = (root: string) => join(recordDir(root), "gate-writes.json");

function readGateWrites(root: string, head: string): Record<string, string> {
  try {
    const j = JSON.parse(readFileSync(writesFile(root), "utf8")) as { head?: string; files?: Record<string, string> };
    return j.head === head && j.files ? j.files : {};
  } catch {
    return {};
  }
}

/**
 * After a gate run on `head`: remember the files its steps changed (dirty now, clean or gate-written at the start),
 * with their content, so the next gate of the same head still counts the tree as clean (`cleanHead`). Returns the
 * paths the steps changed, for a warning: a generated file that differs from the committed one belongs in a commit.
 */
export function recordGateWrites(root: string, head: string, before: string[]): string[] {
  const now = dirtyPaths(root);
  if (now === null || !head) return [];
  const old = readGateWrites(root, head);
  const userDirty = new Set(before.filter((path) => old[path] === undefined));
  const files: Record<string, string> = {};
  for (const path of now) if (!userDirty.has(path)) files[path] = fileHash(root, path);
  try {
    mkdirSync(recordDir(root), { recursive: true, mode: 0o700 });
    writeFileSync(writesFile(root), `${JSON.stringify({ head, files, at: new Date().toISOString() })}\n`);
  } catch {}
  return Object.keys(files).filter((path) => !before.includes(path));
}

/** True when a remote-tracking ref already contains the commit (the forge can attach a status to it). */
export function isPushed(root: string, sha: string): boolean {
  const r = git(["branch", "-r", "--contains", sha], root);
  return r.ok && r.out.split("\n").some((l) => l.trim() && !l.includes(" -> "));
}

function recordDir(root: string): string {
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], root);
  const base = common.ok && common.out ? common.out : join(root, ".git");
  return join(base, "kit-gate-status", String(process.getuid?.() ?? "default"));
}

export function recordVerdict(root: string, v: GateVerdict): void {
  const dir = recordDir(root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${v.sha}.${v.gate}.json`), `${JSON.stringify({ ...v, at: new Date().toISOString() })}\n`);
  const entries = readdirSync(dir).filter((n) => n.endsWith(".json"));
  if (entries.length <= MAX_RECORDS) return;
  const byAge = entries
    .map((name) => ({ name, t: statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((a, b) => b.t - a.t);
  for (const { name } of byAge.slice(MAX_RECORDS)) rmSync(join(dir, name), { force: true });
}

export function readVerdict(root: string, sha: string, gate: string): GateVerdict | null {
  const file = join(recordDir(root), `${sha}.${gate}.json`);
  if (!existsSync(file)) return null;
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as GateVerdict;
    return v.sha === sha && v.gate === gate ? v : null;
  } catch {
    return null;
  }
}

/** Link shown with the status: `KIT_GATE_STATUS_URL` (the runner's run page, a build-queue log), when set. */
export const statusUrl = (env: Record<string, string | undefined> = process.env) =>
  env.KIT_GATE_STATUS_URL?.trim() || undefined;

/** Post one verdict. Never throws: a forge problem comes back as the reason. */
export async function publishVerdict(
  root: string,
  v: GateVerdict,
  open: (dir: string) => Promise<Driver> = (dir) => openForge({ dir }),
): Promise<PublishOutcome> {
  try {
    const driver = await open(root);
    await driver.statusSet(v.sha, {
      state: v.state,
      context: gateContext(v.gate),
      description: describe(v.description),
      ...(v.targetUrl ? { targetUrl: v.targetUrl } : {}),
    });
    return { posted: true, reason: "" };
  } catch (error) {
    const msg = error instanceof ForgeError ? error.message : `forge-error: ${String(error).slice(0, 300)}`;
    return { posted: false, reason: msg };
  }
}

/**
 * After a gate run: record the verdict for the clean head and publish it when the commit is pushed. `sha` is the
 * head taken BEFORE the gate ran (a step that rewrites files must not make a dirty tree look proven).
 */
export async function reportGate(
  root: string,
  v: GateVerdict,
  log: (line: string) => void = (l) => console.error(l),
  open?: (dir: string) => Promise<Driver>,
): Promise<PublishOutcome> {
  recordVerdict(root, v);
  if (!isPushed(root, v.sha)) {
    const rerun = `after pushing, rerun \`kit gate ${v.gate}${v.gate === "full" ? "" : " --status"}\``;
    const alternative = v.gate === "full" ? ", or use `kit forge pr merge` to publish the record when merging" : "";
    const reason = `commit not pushed yet (recorded locally; ${rerun}${alternative})`;
    log(`kit gate ${v.gate}: status ${gateContext(v.gate)} not posted: ${reason}`);
    return { posted: false, reason };
  }
  const out = await publishVerdict(root, v, open);
  log(
    out.posted
      ? `kit gate ${v.gate}: posted ${gateContext(v.gate)} ${v.state} on ${v.sha.slice(0, 12)}`
      : `kit gate ${v.gate}: warning: status ${gateContext(v.gate)} not posted: ${out.reason}`,
  );
  return out;
}

/**
 * Before a merge: when this machine recorded a gate verdict for the PR head and the forge does not show that state
 * yet, publish it (the commit is on the forge now: the PR exists). Returns what it did, for the log.
 */
export async function publishRecordedForHead(root: string, driver: Driver, headSha: string): Promise<string> {
  if (process.env.KIT_GATE_STATUS === "0" || !headSha) return "";
  const v = readVerdict(root, headSha, "full");
  if (!v) return "";
  try {
    const now = (await driver.statusGet(headSha)).statuses.find((s) => s.context === gateContext("full"));
    // A recorded pass replaces anything but a pass; a recorded failure only fills a gap (another machine's later
    // pass of the same commit stays).
    if (now?.state === v.state || (v.state !== "success" && now)) return "";
    await driver.statusSet(headSha, {
      state: v.state,
      context: gateContext("full"),
      description: describe(v.description),
      ...(v.targetUrl ? { targetUrl: v.targetUrl } : {}),
    });
    return `posted recorded ${gateContext("full")} ${v.state} on ${headSha.slice(0, 12)}`;
  } catch (error) {
    return `warning: recorded ${gateContext("full")} not posted: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Before a merge, after `publishRecordedForHead`: the PR head still has no green `kit/gate-full` (every merge needs it,
 * whatever the branch protection says): run `kit gate full` here (cached; it posts the status) when this checkout is
 * cleanly at the head, then publish its record. With the PR's base branch it gates the steps the PR touches
 * (`--affected --base origin/<base>`, like the autopilot's merge gate), so a server-only PR never waits for native
 * lanes it cannot affect; no readable base = every step. A failed gate stops the merge
 * with `status-checks-missing`; a checkout elsewhere only gets a note (the merge then reports the refusal itself).
 */
export async function ensureGateStatus(
  root: string,
  driver: Driver,
  head: string,
  base: string | undefined,
  runGate: (dir: string, base?: string) => Promise<number> = runFullGate,
): Promise<string> {
  if (process.env.KIT_GATE_STATUS === "0" || !head) return "";
  const context = gateContext("full");
  const state = async () =>
    (await driver.statusGet(head).catch(() => null))?.statuses.find((s) => s.context === context)?.state ?? "none";
  if ((await state()) === "success") return "";
  if (cleanHead(root) !== head)
    return `no ${context} success on ${head.slice(0, 12)} and this checkout is not cleanly at it: run \`kit gate full\` on that head, then merge`;
  const code = await runGate(root, base);
  if (code !== 0)
    throw new ForgeError(
      "status-checks-missing",
      `kit gate full failed on ${head.slice(0, 12)} (exit ${code}): not merging`,
    );
  if ((await state()) !== "success") await publishRecordedForHead(root, driver, head);
  return `ran kit gate full on ${head.slice(0, 12)}: ${context} ${await state()}`;
}

/** The `kit gate full` arguments of a merge gate: affected-only against the PR's base when it is known. */
export function fullGateArgs(dir: string, base?: string): string[] {
  return ["gate", "full", "--dir", dir, ...(base ? ["--affected", "--base", `origin/${base}`] : [])];
}

/** `kit gate full` of this same CLI in `dir`; its output goes to stderr (stdout stays the merge's result). */
async function runFullGate(dir: string, base?: string): Promise<number> {
  const main = join(import.meta.dir, "..", "main.ts");
  const p = Bun.spawn([process.execPath, main, ...fullGateArgs(dir, base)], {
    cwd: dir,
    stdout: "pipe",
    stderr: "inherit",
  });
  const out = await new Response(p.stdout).text();
  if (out.trim()) console.error(out.trimEnd());
  return p.exited;
}
