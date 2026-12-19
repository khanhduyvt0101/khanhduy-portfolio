#!/usr/bin/env bun
/**
 * Release of a product whose targets are shell commands (`kit release` level T2/T3, release-contract.md rules 7-8),
 * so the product declares commands and the Kit owns the release glue (what changed, previous ids, builds before
 * switches, `$KIT_READY`, `$KIT_RESULT`, the exit table, the tier A rollback and its check):
 *
 *   bun kit/core/rollout/release-targets-cli.ts run <targets.json>             the release command
 *   bun kit/core/rollout/release-targets-cli.ts rollback <targets.json>        `release.rollback`
 *   bun kit/core/rollout/release-targets-cli.ts rollback --check <targets.json>  `release.rollbackCheck`
 *   bun kit/core/rollout/release-targets-cli.ts wrap -- <command ...>       a product's own release command
 *
 * wrap: the command releases by itself and only reports what it did; the Kit writes `$KIT_RESULT` and the exit. It
 * gets `KIT_TARGETS` (append one line per target: `<id>\t<previous>\t<current or empty>\t<rollback>`; an empty
 * current = not proven out) and `KIT_NOTE` (one line for the record); `KIT_RESULT` is not passed on. Exit 0 + no
 * target = 0 `noop`; exit 0 + every current = 0 `live`; exit 4 = 4 `unchanged` (refused or failed before any
 * switch); anything else, or a target without current = 1 (held for a person, Kit rule 8).
 *
 * targets.json:
 *   { "state": "<file: the previous ids of the last release>",
 *     "always": "<regex: a changed path that selects every target>"?,
 *     "select": "<prints extra target ids for {from}..{commit}, one per line (e.g. a lockfile closure)>"?,
 *     "targets": [ { "id": "api", "changed": "<regex over changed paths>",
 *                    "live": "<prints the live id>", "build": "<builds {commit}>"?, "deploy": "<switches to {commit}>",
 *                    "restore": "<puts {previous} back>", "check": "<proves {current} can be restored>"?,
 *                    "selfRestores": true? } ] }
 * Placeholders: {commit} (full sha), {sha7}, {from}, {previous}, {current}. A failing `select` selects every target. Commands run with `bash -c` in the cwd.
 *
 * run: changed paths = `git diff KIT_LAST_DEPLOYED..KIT_COMMIT` (or `KIT_COMMIT^1` when the last release is unknown or
 * not an ancestor); no selected target = 0 `noop`. The live id of every selected target goes to `state` before
 * anything moves; all builds run in parallel (a failed build = 4 `unchanged`); then `$KIT_READY`; then deploys in the
 * declared order. Exit: 0 `live`; 4 `unchanged` when nothing was switched; 5 `restored` only when every switched
 * target is back on its previous id AND declares `selfRestores` (its deploy restores itself on failure); else 1
 * (partial: held for a person, Kit rule 8: no second automatic undo here).
 * rollback: every target in `state` whose live id differs from the recorded previous id runs `restore`; exit 1 when one
 * fails. --check: every target's `check` with its live id (the previous id of the NEXT release); exit 1 on the first
 * failure. Without `$KIT_RESULT` nothing is written and the exit table stays the same.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assertPin } from "../gates/src/pin.ts";
import { type ReleaseTarget, writeResult } from "./src/release-result.ts";

export interface TargetSpec {
  id: string;
  changed: string;
  live: string;
  build?: string;
  deploy: string;
  restore: string;
  check?: string;
  selfRestores?: boolean;
}
export interface TargetsConfig {
  state: string;
  always?: string;
  select?: string;
  targets: TargetSpec[];
}

/** Shape-check targets.json; throws with the first problem. Pure. */
export function parseConfig(text: string): TargetsConfig {
  const c = JSON.parse(text) as Partial<TargetsConfig>;
  if (!c || typeof c.state !== "string" || !c.state) throw new Error("targets.json: state (file) is required");
  if (!Array.isArray(c.targets) || !c.targets.length) throw new Error("targets.json: targets[] is required");
  const ids = new Set<string>();
  for (const t of c.targets) {
    for (const k of ["id", "changed", "live", "deploy", "restore"] as const)
      if (typeof t?.[k] !== "string" || !t[k]) throw new Error(`targets.json: targets[].${k} is required`);
    if (ids.has(t.id)) throw new Error(`targets.json: duplicate target ${t.id}`);
    ids.add(t.id);
    new RegExp(t.changed);
  }
  if (c.always) new RegExp(c.always);
  return c as TargetsConfig;
}

/** The targets a change selects, in declared order. Pure. */
export function selectTargets(c: TargetsConfig, changed: string[], extra: string[] | null = []): TargetSpec[] {
  const all = extra === null || (c.always ? changed.some((p) => new RegExp(c.always as string).test(p)) : false);
  return c.targets.filter((t) => all || extra?.includes(t.id) || changed.some((p) => new RegExp(t.changed).test(p)));
}

/** Fill {commit} {sha7} {from} {previous} {current}; values are shell-quoted. Pure. */
export function fill(cmd: string, v: Record<string, string>): string {
  return cmd.replace(
    /\{(commit|sha7|from|previous|current)\}/g,
    (_, k: string) => `'${(v[k] ?? "").replace(/'/g, "'\\''")}'`,
  );
}

/**
 * The contract verdict after a failed step (pure): `switched` = targets whose deploy started, `prev`/`now` = live ids.
 */
export function failureVerdict(
  specs: TargetSpec[],
  switched: string[],
  prev: Record<string, string | null>,
  now: Record<string, string | null>,
): { exit: 1 | 4 | 5; state: "unchanged" | "restored" | "live" } {
  if (!switched.length) return { exit: 4, state: "unchanged" };
  const back = switched.every((id) => now[id] && now[id] === prev[id]);
  const self = switched.every((id) => specs.find((s) => s.id === id)?.selfRestores);
  if (back && self) return { exit: 5, state: "restored" };
  return { exit: 1, state: "live" };
}

const sh = (cmd: string): { code: number; out: string } => {
  const r = spawnSync("bash", ["-c", cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim() };
};
const liveId = (t: TargetSpec): string | null => {
  const r = sh(t.live);
  const id = r.out.split("\n").pop()?.trim() ?? "";
  return r.code === 0 && id ? id : null;
};
const run = (cmd: string, label: string): Promise<number> =>
  new Promise((done) => {
    const p = spawn("bash", ["-c", cmd], { stdio: ["ignore", "pipe", "pipe"] });
    const tag = (b: Buffer) => b.toString().replace(/^(?=.)/gm, `[${label}] `);
    p.stdout.on("data", (b: Buffer) => process.stdout.write(tag(b)));
    p.stderr.on("data", (b: Buffer) => process.stderr.write(tag(b)));
    p.on("close", (code) => done(code ?? 1));
  });

function readState(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

async function release(c: TargetsConfig): Promise<number> {
  const commit = process.env.KIT_COMMIT;
  if (!commit) {
    console.error("release-targets: KIT_COMMIT not set");
    return 1;
  }
  const sha7 = sh(`git rev-parse --short=7 ${fill("{commit}", { commit })}`).out || commit.slice(0, 7);
  const last = process.env.KIT_LAST_DEPLOYED ?? "";
  const q = (v: string) => fill("{commit}", { commit: v });
  const from =
    last &&
    sh(`git cat-file -e ${q(`${last}^{commit}`)} && git merge-base --is-ancestor ${q(last)} ${q(commit)}`).code === 0
      ? last
      : `${commit}^1`;
  const changed = sh(`git diff --name-only ${q(from)} ${q(commit)}`)
    .out.split("\n")
    .filter(Boolean);
  let extra: string[] | null = [];
  if (c.select && changed.length) {
    const r = sh(fill(c.select, { commit, from }));
    extra =
      r.code === 0
        ? r.out
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
        : null; // unproven = every target
  }
  const specs = selectTargets(c, changed, extra);
  const t0 = Date.now();
  const secs = () => Math.round((Date.now() - t0) / 1000);
  const prev: Record<string, string | null> = {};
  const cur: Record<string, string | null> = {};
  const result = (state: "live" | "noop" | "unchanged" | "restored", note?: string, restored: string[] = []) =>
    writeResult({
      state,
      targets: specs.map(
        (t): ReleaseTarget => ({
          id: t.id,
          previous: prev[t.id] ?? null,
          current: cur[t.id] ?? null,
          rollback: "pointer",
          ...(restored.includes(t.id) ? { restored: cur[t.id] ?? null } : {}),
        }),
      ),
      phases: { release: secs() },
      ...(note ? { note } : {}),
    });
  if (!specs.length) {
    console.log(`release: ${sha7} changes no target (since ${from.slice(0, 12)}): nothing to deploy`);
    result("noop", `no target changed since ${from.slice(0, 12)}`);
    return 0;
  }
  console.log(`release: ${sha7} -> ${specs.map((t) => t.id).join(" ")} (changes since ${from.slice(0, 12)})`);
  for (const t of specs) prev[t.id] = liveId(t);
  // What is live before anything moves: the rollback restores from it.
  mkdirSync(dirname(c.state), { recursive: true });
  const all = readState(c.state);
  for (const t of specs) if (prev[t.id]) all[t.id] = prev[t.id] as string;
  writeFileSync(`${c.state}.tmp`, `${JSON.stringify(all)}\n`);
  renameSync(`${c.state}.tmp`, c.state);
  const v = { commit, sha7 };
  const fail = (rc: number, switched: string[]) => {
    for (const t of specs) cur[t.id] = liveId(t);
    const verdict = failureVerdict(specs, switched, prev, cur);
    const why = {
      4: "failed before any switch",
      5: "failed; every switched target restored itself",
      1: "PARTIAL: held",
    };
    result(verdict.state, `${why[verdict.exit]} (exit ${rc})`, verdict.exit === 5 ? switched : []);
    console.error(`release: ${sha7} ${why[verdict.exit]} (${switched.join(" ") || "nothing switched"}, exit ${rc})`);
    return verdict.exit;
  };
  // Builds first, all at once: a failed build switches nothing; the release waits for the slowest, not the sum.
  const builds = await Promise.all(specs.map((t) => (t.build ? run(fill(t.build, v), t.id) : Promise.resolve(0))));
  const bad = specs.filter((_, i) => builds[i] !== 0).map((t) => t.id);
  if (bad.length) {
    console.error(`release: build failed: ${bad.join(" ")} (nothing switched)`);
    return fail(1, []);
  }
  if (process.env.KIT_READY) writeFileSync(process.env.KIT_READY, "");
  const switched: string[] = [];
  for (const t of specs) {
    switched.push(t.id);
    const rc = await run(fill(t.deploy, v), t.id);
    if (rc !== 0) return fail(rc, switched);
    cur[t.id] = liveId(t);
  }
  result("live");
  console.log(`release: ${sha7} deployed (${specs.map((t) => t.id).join(" ")})`);
  return 0;
}

/** One `KIT_TARGETS` line -> a result target; null for a blank or malformed line. Pure. */
export function parseTargetLine(line: string): ReleaseTarget | null {
  const [id, previous, current, rollback] = line.split("\t");
  if (!id?.trim()) return null;
  const rb = rollback?.trim();
  return {
    id: id.trim(),
    previous: previous?.trim() || null,
    current: current?.trim() || null,
    rollback: rb === "pointer" || rb === "republish" || rb === "rereview" ? rb : "republish",
  };
}

/** State + exit of a wrapped command from its exit code and reported targets. Pure. */
export function wrapVerdict(
  code: number,
  targets: ReleaseTarget[],
): { exit: 0 | 1 | 4; state: "live" | "noop" | "unchanged" } {
  if (code === 4) return { exit: 4, state: "unchanged" };
  if (code === 0 && !targets.length) return { exit: 0, state: "noop" };
  if (code === 0 && targets.every((t) => t.current)) return { exit: 0, state: "live" };
  return { exit: 1, state: "live" };
}

async function wrap(cmd: string[]): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "kit-wrap-"));
  const tf = join(dir, "targets"),
    nf = join(dir, "note");
  writeFileSync(tf, "");
  const t0 = Date.now();
  const env = { ...process.env, KIT_TARGETS: tf, KIT_NOTE: nf } as Record<string, string>;
  delete env.KIT_RESULT;
  const code = await new Promise<number>((done) => {
    const p = spawn(cmd[0] ?? "false", cmd.slice(1), { stdio: "inherit", env });
    p.on("error", () => done(127));
    p.on("close", (c: number | null) => done(c ?? 1));
  });
  const targets = readFileSync(tf, "utf8")
    .split("\n")
    .map(parseTargetLine)
    .filter((t): t is ReleaseTarget => !!t);
  const note = existsSync(nf) ? readFileSync(nf, "utf8").trim().split("\n").pop() : "";
  const v = wrapVerdict(code, targets);
  writeResult({
    state: v.state,
    targets: v.state === "unchanged" ? [] : targets,
    phases: { release: Math.round((Date.now() - t0) / 1000) },
    ...(note || code !== v.exit
      ? { note: `${note || ""}${code !== v.exit ? ` (command exit ${code})` : ""}`.trim() }
      : {}),
  });
  rmSync(dir, { recursive: true, force: true });
  return v.exit;
}

function rollback(c: TargetsConfig, check: boolean): number {
  if (check) {
    for (const t of c.targets) {
      if (!t.check) continue;
      const current = liveId(t);
      if (!current) {
        console.error(`rollback check: ${t.id}: live id unknown`);
        return 1;
      }
      if (sh(fill(t.check, { current })).code !== 0) {
        console.error(`rollback check: ${t.id} ${current} not restorable`);
        return 1;
      }
    }
    console.log("rollback check: every target restorable");
    return 0;
  }
  const state = readState(c.state);
  if (!Object.keys(state).length) {
    console.error(`rollback: no release state ${c.state}`);
    return 1;
  }
  let rc = 0;
  for (const t of c.targets) {
    const previous = state[t.id];
    if (!previous || liveId(t) === previous) continue;
    console.log(`rollback: ${t.id} -> ${previous}`);
    if (sh(fill(t.restore, { previous })).code !== 0) rc = 1;
  }
  console.log(`rollback: done (exit ${rc})`);
  return rc;
}

if (import.meta.main) {
  assertPin(import.meta.dir);
  const args = process.argv.slice(2);
  const verb = args[0];
  if (verb === "wrap") {
    const cmd = args.slice(args[1] === "--" ? 2 : 1);
    if (!cmd.length) {
      console.error("usage: release-targets-cli.ts wrap -- <command ...>");
      process.exit(2);
    }
    process.exit(await wrap(cmd));
  }
  const checkOnly = args.includes("--check");
  const file = args.filter((a) => !a.startsWith("--"))[1];
  if (!file || (verb !== "run" && verb !== "rollback")) {
    console.error("usage: release-targets-cli.ts run|rollback [--check] <targets.json> | wrap -- <command ...>");
    process.exit(2);
  }
  const cfg = parseConfig(readFileSync(file, "utf8"));
  process.exit(verb === "run" ? await release(cfg) : rollback(cfg, checkOnly));
}
