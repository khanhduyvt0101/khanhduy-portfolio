import { str } from "../args.ts";
import type { Ctx } from "../ctx.ts";
import { findRoot } from "../manifest.ts";
import { fingerprint, pinnedKeys, RELEASE_EXIT, verifyTree } from "../release-sign.ts";
import { actionRequired, fail, KitError, ok, type Result } from "../result.ts";

/**
 * `kit release plan | run | reconcile`: the product's one release entry (release/frame.ts, standard
 * `release-contract.md` rule 7). `kit release keys | verify <dir>`: the release keys pinned in this CLI (fingerprints to compare with the seller's
 * published ones), and the check of an unpacked download before anything from it runs (standard `crypto.md`).
 */
export async function release(ctx: Ctx): Promise<Result> {
  const [verb, dir] = ctx.args.positionals;
  if (verb === "plan" || verb === "run" || verb === "reconcile") return productRelease(ctx, verb);
  const keys = pinnedKeys();
  const prints = keys.map(fingerprint);
  if (verb === "keys")
    return ok(
      { keys: prints },
      prints.length
        ? prints.map((p) => `release key ${p} (Ed25519 + ML-DSA-65)`).join("\n")
        : "no release keys pinned in this kit: releases are not checked",
    );
  if (verb !== "verify" || !dir) throw new KitError(USAGE);
  if (!keys.length)
    return fail("no release keys pinned in this kit: it cannot check a release", RELEASE_EXIT, { keys: [] });
  const st = verifyTree(dir, keys);
  return ok(
    { ...st, keys: prints },
    `${dir}: ${st?.name}@${st?.version} signed with Ed25519 + ML-DSA-65 by a pinned key; every file matches (.git, .kit and node_modules not checked)`,
  );
}

const USAGE =
  'usage: kit release plan [--job <id>] [--check [--strict]] | run [--job <id>] [--commit <sha>] [--wait <s>] [--dry-run] | reconcile [--clear <run> --live "<target>=<id> ..."] | keys | verify <unpacked kit folder>';

async function productRelease(ctx: Ctx, verb: "plan" | "run" | "reconcile"): Promise<Result> {
  const root = findRoot(ctx.args);
  const frame = await import("../release/frame.ts");
  const job = str(ctx.args, "job");
  if (verb === "plan") {
    const ap = await frame.autopilot();
    const s = await ap.config.loadSettings(root);
    const raw = (await import(`${root}/kit.config.ts`).catch(() => ({ default: {} }))) as {
      default?: { release?: { with?: Record<string, string | number | boolean> } };
    };
    const plan = frame.planRelease(s, raw.default?.release, job);
    const strict = ctx.args.flags.strict === true;
    // --check on a product whose jobs never deploy: nothing to release, nothing to check
    if (ctx.args.flags.check === true && !job && !plan.job)
      return ok({ plan }, `release plan ${plan.product}: no job deploys (check ok)`);
    const errors = strict ? [...plan.errors, ...plan.warnings] : plan.errors;
    for (const w of plan.warnings) ctx.print(`warn  ${w}`);
    for (const e of plan.errors) ctx.print(`ERROR ${e}`);
    const line = `release plan ${plan.product}/${plan.job}: ${plan.level} ${plan.command}`;
    if (ctx.args.flags.check === true && errors.length)
      return fail(`kit release plan --check: ${errors.join("; ")}`.slice(0, 900), 5, { plan });
    return ok({ plan }, ctx.args.flags.check === true ? `${line} (check ok, ${plan.warnings.length} warnings)` : line);
  }
  if (verb === "reconcile") {
    const r = await frame.reconcile({
      root,
      dryRun: ctx.dryRun,
      clear: str(ctx.args, "clear"),
      live: str(ctx.args, "live"),
    });
    const list = r.holds.map(
      (h) => `${h.state} ${h.run_id} ${h.commit.slice(0, 12)}: ${h.detail} | look up: ${h.lookup}`,
    );
    if (r.cleared)
      return ok({ ...r }, `release ${r.cleared} reconciled${list.length ? `; still: ${list.join("; ")}` : ""}`);
    if (r.code === 0) return ok({ ...r }, r.why || "no release holds");
    if (r.code === 3)
      return actionRequired(
        r.why,
        { ...r },
        ['kit release reconcile --clear <run> --live "<target>=<id>"'],
        3,
        [r.why, ...list].join("\n"),
      );
    return fail(r.why, r.code, { ...r });
  }
  const wait = str(ctx.args, "wait");
  const r = await frame.runRelease({
    root,
    job,
    commit: str(ctx.args, "commit"),
    dryRun: ctx.dryRun,
    ...(wait !== undefined ? { waitS: Number(wait) } : {}),
  });
  const timing = Object.entries(r.phases)
    .map(([k, v]) => `${k} ${v}s`)
    .join(", ");
  const head = `kit release ${r.plan.product} ${r.commit.slice(0, 12)} (${r.plan.level}): ${r.outcome}`;
  const data = { ...r } as unknown as Record<string, unknown>;
  if (r.code === 0) return ok(data, `${head}${r.why ? ` (${r.why})` : ""}; ${timing}`);
  if (r.hold) return fail(`${head}: product on hold: ${r.why}`, 1, data, ["kit release reconcile --json"]);
  if (r.code === 3)
    return actionRequired(r.why || r.outcome, data, ["kit release reconcile --json"], 3, `${head}: ${r.why}`);
  return fail(`${head}${r.why ? `: ${r.why}` : ""}`, r.code, data);
}
