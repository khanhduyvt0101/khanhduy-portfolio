import type { Ctx } from "../ctx.ts";
import { fingerprint, pinnedKeys, RELEASE_EXIT, verifyTree } from "../release-sign.ts";
import { fail, KitError, ok, type Result } from "../result.ts";

/**
 * `kit release keys | verify <dir>`: the release keys pinned in this CLI (fingerprints to compare with the seller's
 * published ones), and the check of an unpacked download before anything from it runs (standard `crypto.md`).
 */
export async function release(ctx: Ctx): Promise<Result> {
  const [verb, dir] = ctx.args.positionals;
  const keys = pinnedKeys();
  const prints = keys.map(fingerprint);
  if (verb === "keys")
    return ok(
      { keys: prints },
      prints.length
        ? prints.map((p) => `release key ${p} (Ed25519 + ML-DSA-65)`).join("\n")
        : "no release keys pinned in this kit: releases are not checked",
    );
  if (verb !== "verify" || !dir) throw new KitError("usage: kit release keys | verify <unpacked kit folder>");
  if (!keys.length)
    return fail("no release keys pinned in this kit: it cannot check a release", RELEASE_EXIT, { keys: [] });
  const st = verifyTree(dir, keys);
  return ok(
    { ...st, keys: prints },
    `${dir}: ${st?.name}@${st?.version} signed with Ed25519 + ML-DSA-65 by a pinned key; every file matches (.git, .kit and node_modules not checked)`,
  );
}
