#!/usr/bin/env bun
/**
 * Release result of a Worker product's own deploy command (`kit release` level T2, release-contract.md rule 7):
 *   bun kit/core/rollout/release-workers-cli.ts --worker <name>[@<dir>] [--worker ...] -- <deploy command ...>
 * Reads what each Worker serves (wrangler `deployments status`, run in `<dir>`, default `.`) before and after the
 * command, then writes `$KIT_RESULT` and exits by the contract:
 *   command 0 -> 0, `live` (or `noop` when no Worker moved);
 *   command 5 (it rolled back) -> 5 `restored` when every Worker serves its previous version again, else 1;
 *   any other exit -> 4 `unchanged` when no Worker moved (it failed before a switch), else 1 (partial: held).
 * A Worker whose live version cannot be read counts as unknown (no evidence: held). The command's output and the
 * environment (`KIT_*`, Cloudflare credentials) pass through; without `$KIT_RESULT` it only keeps the exit mapping.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { assertPin } from "../gates/src/pin.ts";
import { liveVersionsAsync } from "./src/cloudflare.ts";
import { type ReleaseTarget, writeResult } from "./src/release-result.ts";

assertPin(import.meta.dir);

/** One id for what a Worker serves: the 100% version, or the split (`a@90+b@10`) during a canary. */
export function servedId(versions: { id: string; percentage: number }[]): string | null {
  const live = versions.filter((v) => v.percentage > 0);
  if (!live.length) return null;
  if (live.length === 1) return live[0]?.id ?? null;
  return [...live]
    .sort((a, b) => b.percentage - a.percentage || a.id.localeCompare(b.id))
    .map((v) => `${v.id}@${v.percentage}`)
    .join("+");
}

/** The contract verdict from the command's exit and the Workers' ids before/after (pure). */
export function workersResult(
  code: number | null,
  before: Record<string, string | null>,
  after: Record<string, string | null>,
  seconds: number,
): {
  exit: number;
  result: {
    state: "live" | "noop" | "restored" | "unchanged";
    targets: ReleaseTarget[];
    phases: Record<string, number>;
    note?: string;
  };
} {
  const names = Object.keys(before);
  const known = names.every((n) => before[n] && after[n]);
  const moved = names.filter((n) => before[n] !== after[n]);
  const targets = (extra: (n: string) => Partial<ReleaseTarget> = () => ({})): ReleaseTarget[] =>
    names.map((n) => ({
      id: n,
      previous: before[n] ?? null,
      current: after[n] ?? null,
      rollback: "pointer",
      ...extra(n),
    }));
  const phases = { release: Math.round(seconds) };
  if (code === 0)
    return { exit: 0, result: { state: moved.length || !known ? "live" : "noop", targets: targets(), phases } };
  if (known && !moved.length) {
    if (code === 5)
      return { exit: 5, result: { state: "restored", targets: targets((n) => ({ restored: after[n] })), phases } };
    return {
      exit: 4,
      result: { state: "unchanged", targets: targets(), phases, note: `deploy exited ${code}; no Worker moved` },
    };
  }
  const why = known ? `${moved.join(", ")} not back on the previous version` : "a live version could not be read";
  return { exit: 1, result: { state: "live", targets: targets(), phases, note: `deploy exited ${code}: ${why}` } };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const sep = argv.indexOf("--");
  const workers: { name: string; cwd: string }[] = [];
  for (let i = 0; i < (sep < 0 ? argv.length : sep); i++)
    if (argv[i] === "--worker" && argv[i + 1]) {
      const [name = "", dir] = (argv[++i] ?? "").split("@");
      workers.push({ name, cwd: resolve(dir || ".") });
    }
  const command = sep < 0 ? [] : argv.slice(sep + 1);
  if (!workers.length || !workers.every((w) => /^[a-z0-9-]+$/.test(w.name)) || !command.length) {
    console.error("usage: release-workers-cli.ts --worker <name>[@<dir>] [--worker ...] -- <deploy command ...>");
    process.exit(2);
  }
  // every Worker at once (one wrangler call each, ~2 s): the frame adds two reads to the release, not 2 x N
  const read = async () =>
    Object.fromEntries(
      await Promise.all(
        workers.map(async (w) => [
          w.name,
          servedId(await liveVersionsAsync({ dryRun: false }, { ...w, config: "wrangler.jsonc" }).catch(() => [])),
        ]),
      ),
    ) as Record<string, string | null>;
  const before = await read();
  const t0 = performance.now();
  const run = spawnSync(command[0] as string, command.slice(1), { stdio: "inherit" });
  const seconds = (performance.now() - t0) / 1000;
  const { exit, result } = workersResult(run.status, before, await read(), seconds);
  writeResult(result);
  if (exit !== run.status) console.error(`release-workers: deploy exit ${run.status} -> ${exit} (${result.state})`);
  process.exit(exit);
}
