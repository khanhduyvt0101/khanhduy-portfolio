import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { bool, str } from "../args.ts";
import type { Ctx } from "../ctx.ts";
import { readText, tryReadJson, writeText } from "../fsx.ts";
import { git } from "../git.ts";
import { findRoot } from "../manifest.ts";
import { EXIT, fail, KitError, ok, type Result } from "../result.ts";

/**
 * `kit events check | gen | audit` (tracking.md "Catalogue checks"). The rules live in kit/core/watch
 * (`catalogue.ts`, `catalogue-check.ts`); this file reads the repo, git and Watch and reports.
 */
const CATALOGUE = "telemetry/events.json";
const BASELINE = "telemetry/lint-baseline.json";
const GEN_DEFAULT = "telemetry/events.gen.ts";

// Products vendor kit/core/watch beside kit/core/cli (in the kit, the host/watch shim forwards to core/watch).
const rules = async () => {
  try {
    const [c, k] = await Promise.all([
      import("../../../watch/catalogue.ts"),
      import("../../../watch/catalogue-check.ts"),
    ]);
    return { ...c, ...k };
  } catch {
    throw new KitError("kit/core/watch is not installed: kit add modules watch/js", EXIT.internal);
  }
};
type Rules = Awaited<ReturnType<typeof rules>>;
type Catalogue = import("../../../watch/catalogue.ts").Catalogue;

function readCatalogue(root: string): { catalogue: Catalogue | null; raw: string | null } {
  const raw = readText(join(root, CATALOGUE));
  if (raw === null) return { catalogue: null, raw };
  try {
    return { catalogue: JSON.parse(raw) as Catalogue, raw };
  } catch (e) {
    throw new KitError(`${CATALOGUE} is not JSON: ${(e as Error).message}`, EXIT.checks);
  }
}

const tracked = (root: string) =>
  git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root).out.split("\0").filter(Boolean);

/** The catalogue at the last release: `--base <ref>`, else the newest tag reachable from HEAD that has one. */
function baseCatalogue(root: string, base: string | undefined): { ref: string | null; catalogue: Catalogue | null } {
  const refs = base
    ? [base]
    : git(["tag", "--merged", "HEAD", "--sort=-creatordate"], root).out.split("\n").filter(Boolean).slice(0, 50);
  for (const ref of refs) {
    const shown = git(["show", `${ref}:${CATALOGUE}`], root);
    if (shown.ok)
      try {
        return { ref, catalogue: JSON.parse(shown.out) as Catalogue };
      } catch {
        return { ref, catalogue: null };
      }
    if (base) throw new KitError(`--base ${base}: no ${CATALOGUE} there`, EXIT.checks);
  }
  return { ref: null, catalogue: null };
}

async function check(ctx: Ctx, root: string, r: Rules): Promise<Result> {
  const { catalogue } = readCatalogue(root);
  if (!catalogue)
    return ok({ catalogue: false }, `no ${CATALOGUE} yet: nothing to check (tracking.md: write one before tracking)`, [
      "skill kit-tracking",
    ]);
  const problems = r.validateCatalogue(catalogue);
  const base = baseCatalogue(root, str(ctx.args, "base"));
  const breaking = base.catalogue ? r.releaseDiff(base.catalogue, catalogue) : [];
  const files = tracked(root)
    .filter((p) => r.scannable(p) || r.nativeEnumFile(p))
    .map((path) => ({ path, text: readText(join(root, path)) ?? "" }));
  const known = r.knownNames(catalogue);
  const hits = {
    unknown_track: r.unknownTrackCalls(files, known),
    raw_sdk_import: r.rawSdkImports(files),
    native_unknown: r.unknownNativeNames(files, known),
  };
  const counts = {
    unknown_track: hits.unknown_track.length,
    raw_sdk_import: hits.raw_sdk_import.length,
    native_unknown: hits.native_unknown.length,
  };
  const baseline = tryReadJson<Record<string, number>>(join(root, BASELINE));
  const { up, down } = r.ratchet(counts, baseline);
  if (bool(ctx.args, "update-baseline") && !problems.length && !breaking.length) {
    if (up.length && !ctx.yes)
      return fail(`raising the baseline needs --yes: ${up.join(", ")}`, EXIT.confirm, { counts, up });
    if (!ctx.dryRun) writeText(join(root, BASELINE), `${JSON.stringify(counts, null, 2)}\n`);
    return ok({ counts, baseline: BASELINE }, `${BASELINE} = ${JSON.stringify(counts)}`);
  }
  const data = { problems, breaking, base: base.ref, counts, baseline, up, down, hits };
  const lines = [
    ...problems.map((p) => `catalogue: ${p}`),
    ...breaking.map((p) => `since ${base.ref}: ${p}`),
    ...(up.length
      ? [
          `ratchet up (${BASELINE}): ${up.join(", ")}`,
          ...Object.values(hits)
            .flat()
            .slice(0, 20)
            .map((h) => `  ${h.path}:${h.line} ${h.name}`),
        ]
      : []),
  ];
  if (lines.length)
    return fail(
      lines.join("\n"),
      EXIT.checks,
      data,
      up.length ? ["catalogue the name, or kit events check --json"] : [],
    );
  const note = down.length ? `; lower the baseline: kit events check --update-baseline (${down.join(", ")})` : "";
  return ok(
    data,
    `${CATALOGUE} ok (${Object.keys(catalogue.events ?? {}).length} events${base.ref ? `, release diff vs ${base.ref}` : ", no release tag yet"})${note}`,
    down.length ? ["kit events check --update-baseline"] : [],
  );
}

/** Generated files: `--out a,b`, else every tracked `events.gen.ts` outside kit/, else telemetry/events.gen.ts. */
function genTargets(ctx: Ctx, root: string): string[] {
  const out = str(ctx.args, "out");
  if (out)
    return out
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const found = tracked(root).filter((p) => /(^|\/)events\.gen\.ts$/.test(p) && !p.startsWith("kit/"));
  return found.length ? found : [GEN_DEFAULT];
}

async function gen(ctx: Ctx, root: string, r: Rules): Promise<Result> {
  const { catalogue } = readCatalogue(root);
  if (!catalogue) return ok({ catalogue: false }, `no ${CATALOGUE} yet: nothing to generate`);
  const problems = r.validateCatalogue(catalogue);
  if (problems.length) return fail(`fix ${CATALOGUE} first: ${problems.join("; ")}`, EXIT.checks, { problems });
  const checkOnly = bool(ctx.args, "check");
  const stale: string[] = [];
  const targets = genTargets(ctx, root);
  for (const target of targets) {
    const rel = relative(dirname(join(root, target)), join(root, CATALOGUE)) || CATALOGUE;
    const text = r.generateTs(catalogue, rel.startsWith(".") ? rel : `./${rel}`);
    if (readText(join(root, target)) === text) continue;
    stale.push(target);
    if (!checkOnly && !ctx.dryRun) writeText(join(root, target), text);
  }
  if (checkOnly && stale.length)
    return fail(`stale, run kit events gen: ${stale.join(", ")}`, EXIT.checks, { stale }, ["kit events gen"]);
  return ok(
    { targets, written: checkOnly || ctx.dryRun ? [] : stale, stale },
    stale.length && !checkOnly
      ? `${ctx.dryRun ? "would write" : "wrote"} ${stale.join(", ")}`
      : "generated files are current",
  );
}

/** One call of the watch CLI (`KIT_WATCH_CLI`, else `watch` on PATH). */
function watchCli(args: string[], stdin?: string): { ok: boolean; out: string; err: string } {
  const bin = process.env.KIT_WATCH_CLI || "watch";
  try {
    const p = Bun.spawnSync([bin, ...args], {
      stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    return { ok: p.exitCode === 0, out: p.stdout.toString(), err: p.stderr.toString().trim() };
  } catch (e) {
    return { ok: false, out: "", err: (e as Error).message };
  }
}

/** The catalogue as it was `days` ago (git), so only events catalogued a full window ago can be missing. */
function oldCatalogue(root: string, days: number): Catalogue | null {
  const at = git(["rev-list", "-1", `--before=${days} days ago`, "HEAD", "--", CATALOGUE], root).out;
  if (!at) return null;
  const shown = git(["show", `${at}:${CATALOGUE}`], root);
  try {
    return shown.ok ? (JSON.parse(shown.out) as Catalogue) : null;
  } catch {
    return null;
  }
}

/**
 * `kit events audit`: one deterministic read per day (run it under `watch cron run`). Findings become `warning`
 * issues keyed `telemetry/<kind>/<event>` with `--report`; issues of that shape no longer found are resolved.
 */
async function audit(ctx: Ctx, root: string, r: Rules): Promise<Result> {
  const { catalogue } = readCatalogue(root);
  if (!catalogue) return ok({ catalogue: false }, `no ${CATALOGUE}: nothing to audit`);
  const project = str(ctx.args, "project") ?? catalogue.product;
  const days = Math.max(1, Math.min(90, Number(str(ctx.args, "days") ?? 30) || 30));
  const read = watchCli(["events", "-p", project, "--days", String(days), "--json"]);
  if (!read.ok) return fail(`watch events -p ${project}: ${read.err || "failed"}`, EXIT.internal, { project });
  let rows: { event?: string; count?: number }[];
  try {
    rows = JSON.parse(read.out || "[]");
  } catch {
    return fail(`watch events -p ${project}: answer is not JSON`, EXIT.internal, { project });
  }
  const seen = Object.fromEntries(rows.filter((x) => x.event).map((x) => [x.event as string, x.count ?? 0]));
  const findings = r.auditFindings(catalogue, seen, oldCatalogue(root, days));
  const report = bool(ctx.args, "report") && !ctx.dryRun;
  const resolved: string[] = [];
  if (report) {
    if (findings.length) {
      const items = findings.map((f) =>
        JSON.stringify({
          type: "error",
          level: "warning",
          platform: "other",
          message: `${f.key}: ${f.message}`,
          fingerprint: [f.key],
          tags: { source: "kit-events-audit" },
          service: "events-audit",
        }),
      );
      const sent = watchCli(["send", "-p", project, "--prod", "-"], `${items.join("\n")}\n`);
      if (!sent.ok) return fail(`watch send: ${sent.err || "failed"}`, EXIT.internal, { findings });
    }
    const open = watchCli(["issues", "-p", project, "--status", "unresolved", "--query", "telemetry/", "--json"]);
    const keys = new Set(findings.map((f) => f.key));
    if (open.ok)
      for (const issue of JSON.parse(open.out || "[]") as { short_id: string; title?: string }[]) {
        const key = /^(telemetry\/(missing|unknown)\/[^:\s]+)/.exec(issue.title ?? "")?.[1];
        if (
          key &&
          !keys.has(key) &&
          watchCli(["resolve", issue.short_id, "--note", "kit events audit: no longer found"]).ok
        )
          resolved.push(issue.short_id);
      }
  }
  const human = findings.length
    ? [
        `${findings.length} finding(s) for ${project} over ${days} days:`,
        ...findings.map((f) => `  ${f.key}: ${f.message}`),
      ]
    : [`${project}: no telemetry findings over ${days} days`];
  if (resolved.length) human.push(`resolved: ${resolved.join(", ")}`);
  return ok(
    { project, days, findings, reported: report, resolved },
    human.join("\n"),
    report || !findings.length ? [] : ["kit events audit --report"],
  );
}

export async function events(ctx: Ctx): Promise<Result> {
  const action = ctx.args.positionals[0] ?? "";
  if (!["check", "gen", "audit"].includes(action))
    throw new KitError("usage: kit events check|gen|audit (kit events --help)", EXIT.internal);
  const root = findRoot(ctx.args, false);
  if (!existsSync(root)) throw new KitError(`no such directory: ${root}`, EXIT.internal);
  const r = await rules();
  if (action === "check") return check(ctx, root, r);
  if (action === "gen") return gen(ctx, root, r);
  return audit(ctx, root, r);
}
