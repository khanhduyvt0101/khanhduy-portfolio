import { join } from "node:path";
import type { Ctx } from "../ctx.ts";
import { tryReadJson, writeJson } from "../fsx.ts";
import { isLocalUpstream } from "../git.ts";
import { upstreamVersions } from "../kitsource.ts";
import { findRoot, loadManifest } from "../manifest.ts";
import { ok, type Result } from "../result.ts";
import { compareVersions } from "../semver.ts";

interface CheckCache {
  upstream: string;
  versions: string[];
  at: string;
}

/** `kit check`: compares the installed version with the `<tagPrefix>x.y.z` tags upstream. Reads tags only. */
export async function check(ctx: Ctx): Promise<Result> {
  const root = findRoot(ctx.args);
  const manifest = loadManifest(root);
  const { version: installed, upstream } = manifest.kit;
  const cacheFile = join(root, ".kit", "cache", "check.json");

  let versions: string[];
  let source = "upstream";
  let checkedAt = new Date().toISOString();
  if (ctx.offline && !isLocalUpstream(upstream)) {
    const cached = tryReadJson<CheckCache>(cacheFile);
    if (!cached || cached.upstream !== upstream)
      return ok(
        { installed, latest: null, updateAvailable: null, upstream, checked: false },
        `kit ${installed}; upstream not checked (--offline)`,
      );
    versions = cached.versions;
    source = "cache";
    checkedAt = cached.at;
  } else {
    versions = upstreamVersions(manifest.kit);
    writeJson(cacheFile, { upstream, versions, at: checkedAt } satisfies CheckCache);
  }

  const newer = versions.filter((v) => compareVersions(v, installed) > 0);
  const latest = versions.at(-1) ?? null;
  const data = {
    installed,
    latest,
    updateAvailable: newer.length > 0,
    newer,
    upstream,
    checked: true,
    source,
    checkedAt,
  };
  if (newer.length === 0) return ok(data, `kit ${installed} is up to date`);
  return ok(data, `kit ${installed} -> ${latest} available (${newer.length} release${newer.length > 1 ? "s" : ""})`, [
    "kit update --plan --json",
  ]);
}
