/**
 * Several units of one release (API, website, app Workers) rolled out at the same time, each with its own canary,
 * health, error check and rollback. One unit failing makes the others fail their next health check (so they roll
 * back themselves), and every unit this run already promoted is sent back to its previous version: a release is
 * all or nothing. Do not pass one `budget` to the units: they run concurrently, so each gets its own monitoring
 * deadline (the same wall-clock window); share an absolute `deadlineMs` instead when the release needs one.
 *
 * `promoteAfter` keeps the old order guarantee where it matters: `{ web: ["api"] }` lets the website's canary run
 * next to the API's, but its move to 100% waits until the API reached 100% (a failed API stops it instead), so
 * most users never get a new client talking to the old server.
 */
import { type RolloutOptions, type RolloutResult, rollout } from "./rollout.ts";

export interface ParallelResult {
  ok: boolean;
  results: { name: string; result: RolloutResult; reverted?: "ok" | "failed" }[];
  /** First unit that failed and why; undefined when every unit deployed. */
  failure?: string;
}

export async function rolloutParallel(
  units: RolloutOptions[],
  options: { log?: (line: string) => void; promoteAfter?: Record<string, string[]> } = {},
): Promise<ParallelResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  if (units.some((u) => u.budget))
    throw new Error("rolloutParallel: units run concurrently, a shared monitor budget would be charged several times");
  const state: { failure?: string } = {};
  const names = new Set(units.map((u) => u.name));
  for (const [name, deps] of Object.entries(options.promoteAfter ?? {}))
    for (const dep of deps)
      if (!names.has(name) || !names.has(dep) || dep === name)
        throw new Error(`rolloutParallel: promoteAfter ${name} -> ${dep} names a unit that is not in this release`);
  const after = options.promoteAfter ?? {};
  const cyclic = (name: string, seen: string[]): boolean =>
    seen.includes(name) || (after[name] ?? []).some((dep) => cyclic(dep, [...seen, name]));
  if (Object.keys(after).some((name) => cyclic(name, []))) throw new Error("rolloutParallel: promoteAfter has a cycle");
  // Settles when the unit reached 100% (true) or ended without it (false).
  const full = new Map<string, { promise: Promise<boolean>; settle: (ok: boolean) => void }>();
  for (const name of names) {
    let settle: (ok: boolean) => void = () => {};
    const promise = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    full.set(name, { promise, settle });
  }
  const results = await Promise.all(
    units.map(async (unit) => {
      const health: RolloutOptions["health"] = async (version) =>
        version && state.failure ? { ok: false, detail: `stopped: ${state.failure}` } : unit.health(version);
      const deps = options.promoteAfter?.[unit.name] ?? [];
      const driver: RolloutOptions["driver"] = {
        ...unit.driver,
        split: async (parts, message) => {
          const promotes = parts.length === 1 && parts[0]?.percentage === 100 && !message.startsWith("auto-rollback");
          if (promotes && deps.length) {
            log(`> ${unit.name}: 100% waits for ${deps.join(", ")} to reach 100%`);
            const ready = await Promise.all(deps.map((d) => full.get(d)?.promise));
            if (!ready.every(Boolean) || state.failure)
              return { ok: false, detail: `not promoted: ${state.failure ?? `${deps.join(", ")} did not reach 100%`}` };
          }
          const answer = await unit.driver.split(parts, message);
          if (promotes && (answer === true || (typeof answer === "object" && answer.ok)))
            full.get(unit.name)?.settle(true);
          return answer;
        },
      };
      let result: RolloutResult;
      try {
        result = await rollout({ ...unit, driver, health });
      } catch (error) {
        result = { outcome: "failed", reached: [], detail: String(error) };
      }
      if (result.outcome !== "deployed") state.failure ??= `${unit.name} ${result.outcome}: ${result.detail}`;
      full.get(unit.name)?.settle(result.outcome === "deployed");
      return { unit, result };
    }),
  );
  const out: ParallelResult = { ok: !state.failure, results: [], failure: state.failure };
  for (const { unit, result } of results) {
    const entry: ParallelResult["results"][number] = { name: unit.name, result };
    // A promoted unit of a failed release goes back to the version it replaced (a first deploy has none: kept).
    if (state.failure && result.outcome === "deployed" && result.previous && !unit.dryRun) {
      log(`${unit.name}: another unit failed (${state.failure}). Rolling back to ${result.previous}.`);
      let ok = false;
      try {
        const answer = await unit.driver.split(
          [{ id: result.previous, percentage: 100 }],
          `auto-rollback ${unit.release} (sibling failed)`,
        );
        ok = answer === true || (typeof answer === "object" && answer.ok);
      } catch (error) {
        log(`rollback error: ${String(error)}`);
      }
      entry.reverted = ok ? "ok" : "failed";
      if (!ok) log(`ROLLBACK FAILED for ${unit.name}: send all traffic to ${result.previous} now.`);
    }
    out.results.push(entry);
  }
  return out;
}
