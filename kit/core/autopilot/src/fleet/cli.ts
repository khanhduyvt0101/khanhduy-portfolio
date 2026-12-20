/**
 * Host-side fleet commands (`autopilot lane|dispatch|reap|fleet ...`). They read the host's fleet config
 * (`--fleet-config`, else `$KIT_FLEET_CONFIG`, else `/etc/kit-host/fleet-host.json`), never a product's kit.config
 * directly, and run from the host's Kit checkout.
 */
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadSettings } from "../config.ts";
import type { Settings } from "../types.ts";
import { firings, nextFiring, parseCron } from "./cron.ts";
import { configHash, type Deps, dispatch, manifestState, realDeps, reap, runLane } from "./engine.ts";
import { isLane, makeEntry } from "./lanes.ts";
import {
  fleetDir,
  laneIntervalMs,
  type Manifest,
  modeOf,
  openQueue,
  type ProductManifest,
  readManifest,
  readOwners,
  writeManifest,
} from "./state.ts";

export type HostFleet = {
  stateDir: string;
  scriptsDir: string;
  scheduler?: { type?: string; jobsFile?: string };
  products: Record<
    string,
    { repo: string; platform?: boolean; project?: string; watchProject?: string; hubWatchProjects?: string[] }
  >;
};

/** Watch project of each product for the Hub: its own setting, else the first project the Hub reads for it, else its id. */
export function productProjects(h: HostFleet): Record<string, string> {
  return Object.fromEntries(
    Object.entries(h.products).map(([p, v]) => [p, v.project ?? v.watchProject ?? v.hubWatchProjects?.[0] ?? p]),
  );
}

export function loadHostFleet(file: string): HostFleet {
  const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<HostFleet>;
  if (!raw.products) throw new Error(`${file}: "products" is required`);
  return {
    stateDir: raw.stateDir ?? "/root/.local/state/kit-autopilot",
    scriptsDir: raw.scriptsDir ?? "/root/.hermes/scripts",
    scheduler: raw.scheduler,
    products: raw.products,
  };
}

type SchedJob = {
  id: string;
  name: string;
  schedule_display?: string;
  schedule?: { expr?: string };
  state?: string;
  enabled?: boolean;
};

/** Hermes scheduler jobs named `kit-ap-<product>-*` (not those of a longer product id). */
export function productJobs(all: SchedJob[], products: string[], product: string): SchedJob[] {
  return all.filter(
    (j) =>
      j.name?.startsWith(`kit-ap-${product}-`) &&
      !products.some((o) => o !== product && o.startsWith(`${product}-`) && j.name.startsWith(`kit-ap-${o}-`)),
  );
}

/**
 * The manifest from what the host's scheduler runs today (the legacy jobs = ground truth of crons and shims) plus each
 * product's job kinds/lanes from its kit.config (host Kit loader). `kit-fleet install` writes the same shape.
 */
export async function manifestFromScheduler(h: HostFleet, now = Date.now(), stateDir = h.stateDir): Promise<Manifest> {
  // a lane the fleet already owns had its own scheduler jobs paused for the cut-over: that pause says nothing about
  // the job, so such entries keep the `paused` they had in the previous manifest (else a refresh stops them all)
  const prev = readManifest(stateDir);
  const owners = readOwners(stateDir);
  const file = h.scheduler?.jobsFile ?? "/root/.hermes/cron/jobs.json";
  const d = JSON.parse(readFileSync(file, "utf8")) as { jobs?: SchedJob[] } | SchedJob[];
  const all = Array.isArray(d) ? d : (d.jobs ?? []);
  const names = Object.keys(h.products);
  const out: Manifest = { version: 1, generatedAt: new Date(now).toISOString(), products: {} };
  for (const product of names) {
    const p = h.products[product] as { repo: string; platform?: boolean };
    const kinds: Record<string, string> = {};
    const lanes: Record<string, string> = {};
    const minIntervalH: Record<string, number> = {};
    let fleet: ProductManifest["fleet"];
    try {
      const s = await loadSettings(p.repo);
      for (const j of s.jobs) {
        kinds[j.id] = j.kind;
        if (j.lane && isLane(j.lane)) lanes[j.id] = j.lane;
        if (j.minIntervalH) minIntervalH[j.id] = j.minIntervalH;
      }
      fleet = s.fleet;
    } catch {}
    const entries = productJobs(all, names, product)
      .filter((j) => j.state !== "completed")
      .map((j) => {
        const id = j.name.slice("kit-ap-".length);
        const cron = j.schedule?.expr ?? j.schedule_display ?? "";
        const shim = join(h.scriptsDir, `${j.name}.sh`);
        const tmo = existsSync(shim) ? /RuntimeMaxSec=(\d+)/.exec(readFileSync(shim, "utf8"))?.[1] : undefined;
        const e = makeEntry(product, id, cron, shim, kinds, {
          platform: p.platform,
          lanes,
          timeoutS: tmo ? Number(tmo) : undefined,
          minIntervalH,
        });
        if (modeOf(owners, product, e.lane, prev?.products[product]) === "fleet") {
          const was = prev?.products[product]?.entries.find((x) => x.id === e.id)?.paused;
          return was ? { ...e, paused: true } : e;
        }
        return j.state === "paused" || j.enabled === false ? { ...e, paused: true } : e;
      });
    out.products[product] = {
      repo: p.repo,
      ...(p.platform ? { platform: true } : {}),
      ...(configHash(p.repo) ? { configHash: configHash(p.repo) } : {}),
      ...(fleet ? { fleet } : {}),
      entries,
    };
  }
  return out;
}

/** One product's entries computed by the host Kit from its kit.config (for `kit-fleet install`). */
/** What `autopilot schedule` lists for a product (main.ts passes its own function: importing main.ts from here would
 *  wait on the entry module itself and hang). */
export type ScheduleFn = (s: Settings) => { entries: { id: string; cron: string; timeoutS: number }[] };

export async function productManifest(
  product: string,
  repo: string,
  scriptsDir: string,
  platform: boolean,
  schedule: ScheduleFn,
): Promise<ProductManifest> {
  const s = await loadSettings(repo);
  const kinds = Object.fromEntries(s.jobs.map((j) => [j.id, j.kind]));
  const lanes = Object.fromEntries(s.jobs.filter((j) => j.lane && isLane(j.lane)).map((j) => [j.id, j.lane as string]));
  const minIntervalH = Object.fromEntries(
    s.jobs.filter((j) => j.minIntervalH).map((j) => [j.id, j.minIntervalH as number]),
  );
  const entries = schedule(s).entries.map((e) =>
    makeEntry(product, e.id, e.cron, join(scriptsDir, `kit-ap-${e.id}.sh`), kinds, {
      platform,
      lanes,
      timeoutS: e.timeoutS,
      minIntervalH,
    }),
  );
  return {
    repo,
    ...(platform ? { platform: true } : {}),
    ...(configHash(repo) ? { configHash: configHash(repo) } : {}),
    ...(s.fleet ? { fleet: s.fleet } : {}),
    entries,
  };
}

// --- shadow evidence ------------------------------------------------------------------------------------------------

export type DiffRow = {
  product: string;
  job: string;
  lane: string;
  legacy: number;
  shadow: number;
  missed: string[];
  extra: string[];
  nextLegacy: string | null;
  nextFleet: string | null;
  nextSame: boolean | null;
};

/**
 * Shadow decisions vs what the legacy scheduler really fired (Hermes `executions.db` `scheduled_instant`) per product
 * job since `sinceMs`, only over the minutes both sides were watching (from the first shadow tick of that lane), plus
 * each job's next slot (Hermes `next_run_at` vs the lane's cron). Clean = no miss, no extra, every next slot equal.
 */
export function shadowDiff(
  stateDir: string,
  jobsFile: string,
  executionsDb: string,
  sinceMs: number,
  nowMs = Date.now(),
): {
  rows: DiffRow[];
  ticks: Record<string, number>;
  clean: Record<string, boolean>;
  manifests: Record<string, string>;
} {
  const manifest = readManifest(stateDir);
  if (!manifest) throw new Error("no fleet/manifest.json");
  const d = JSON.parse(readFileSync(jobsFile, "utf8")) as { jobs?: SchedJob[] } | SchedJob[];
  const all = (Array.isArray(d) ? d : (d.jobs ?? [])) as (SchedJob & { next_run_at?: string })[];
  const byName = new Map(all.map((j) => [j.name, j]));
  const q = openQueue(stateDir);
  const ex = existsSync(executionsDb) ? new Database(executionsDb, { readonly: true }) : null;
  const rows: DiffRow[] = [];
  const ticks: Record<string, number> = {};
  const manifests: Record<string, string> = {};
  try {
    // only clean ticks count (a tick that failed proves nothing about the lane)
    for (const t of q
      .query<{ name: string; n: number }, [number]>(
        "select name, count(*) as n from ticks where at > ? and ok = 1 group by name",
      )
      .all(sinceMs))
      ticks[t.name] = t.n;
    for (const [product, pm] of Object.entries(manifest.products)) {
      // a kit.config changed since the manifest was written: the slots compared below may not be the product's any
      // more (a weekly step's next slot proves only the old config), so every lane of it is refused until reinstall
      manifests[product] = manifestState(pm.repo, pm.configHash);
      if (manifests[product] !== "ok")
        for (const lane of new Set(pm.entries.map((e) => e.lane)))
          rows.push({
            product,
            job: "(manifest)",
            lane,
            legacy: 0,
            shadow: 0,
            missed: [],
            extra: [],
            nextLegacy: `kit.config ${manifests[product]}`,
            nextFleet: `run kit-fleet install ${product}`,
            nextSame: false,
          });
      for (const e of pm.entries) {
        // on-demand entries (no schedule) have no slots to compare
        if (!e.cron?.trim()) continue;
        const first = q
          .query<{ t: number | null }, [string, string, number]>(
            "select min(decided_at) as t from shadow where product = ? and lane = ? and decided_at > ?",
          )
          .get(product, e.lane, sinceMs)?.t;
        const lastEval = q
          .query<{ at: number }, [string, string]>("select at from evals where lane = ? and product = ?")
          .get(e.lane, product)?.at;
        // the lane's first tick looked back one lane interval: compare from there
        const back = laneIntervalMs(e.lane);
        const job = byName.get(`kit-ap-${e.id}`);
        // decisions made since the shadow started (its first tick looks back one interval, so a slot may be older
        // than `since`: filtering on the slot made such a slot "missed" although the legacy side counts it)
        const shadowSlots = new Set(
          q
            .query<{ slot: number }, [string, string, number]>(
              "select slot from shadow where product = ? and job = ? and decided_at > ? and would = 'enqueue'",
            )
            .all(product, e.job, sinceMs)
            .map((r) => r.slot),
        );
        const legacySlots = new Set<number>();
        if (ex && job && first)
          for (const r of ex
            .query<{ s: string }, [string]>(
              "select scheduled_instant as s from executions where job_id = ? and scheduled_instant is not null",
            )
            .all(job.id)) {
            const t = Date.parse(r.s);
            if (t > first - back && t <= (lastEval ?? nowMs)) legacySlots.add(Math.floor(t / 60_000) * 60_000);
          }
        // the lane's first tick looks back one interval: legacy slots older than that window are not comparable
        const window = (t: number) => !!first && t > first - back && t <= (lastEval ?? 0);
        const expected = (() => {
          try {
            return firings(parseCron(e.cron), (first ?? nowMs) - back, lastEval ?? 0);
          } catch {
            return [];
          }
        })();
        const missed = [...legacySlots].filter(
          (t) => window(t) && !shadowSlots.has(t) && !e.paused && e.job !== "retry",
        );
        const extra = [...shadowSlots].filter((t) => window(t) && !legacySlots.has(t) && !expected.includes(t));
        let nextFleet: number | null = null;
        try {
          nextFleet = e.paused ? null : nextFiring(parseCron(e.cron), nowMs);
        } catch {}
        const nl = job?.next_run_at ? Math.floor(Date.parse(job.next_run_at) / 60_000) * 60_000 : null;
        rows.push({
          product,
          job: e.job,
          lane: e.lane,
          legacy: legacySlots.size,
          shadow: shadowSlots.size,
          missed: missed.map((t) => new Date(t).toISOString().slice(0, 16)),
          extra: extra.map((t) => new Date(t).toISOString().slice(0, 16)),
          nextLegacy: nl ? new Date(nl).toISOString().slice(0, 16) : null,
          nextFleet: nextFleet ? new Date(nextFleet).toISOString().slice(0, 16) : null,
          // a slot due right now may already be past in one of the two views: equal, or legacy one firing behind
          nextSame: nl === null || nextFleet === null || e.paused ? null : nl === nextFleet || nl < nowMs,
        });
      }
    }
  } finally {
    q.close();
    ex?.close();
  }
  const clean: Record<string, boolean> = {};
  for (const r of rows)
    clean[r.product] = (clean[r.product] ?? true) && !r.missed.length && !r.extra.length && r.nextSame !== false;
  return { rows, ticks, clean, manifests };
}

// --- CLI ------------------------------------------------------------------------------------------------------------

export type CliOut = { code: number; data: Record<string, unknown>; human: string };

export async function fleetCommand(
  pos: string[],
  flags: Record<string, string>,
  schedule: ScheduleFn,
  deps: Deps = realDeps(),
): Promise<CliOut> {
  const file = flags["fleet-config"] || process.env.KIT_FLEET_CONFIG || "/etc/kit-host/fleet-host.json";
  const h = loadHostFleet(file);
  const stateDir = flags["state-dir"] || h.stateDir;
  deps.host ??= {
    jobsFile: flags["jobs-file"] || h.scheduler?.jobsFile || "/root/.hermes/cron/jobs.json",
    projects: productProjects(h),
  };
  const [cmd, sub, arg] = pos;
  if (cmd === "lane") {
    const lane = sub === "run" ? arg : sub;
    if (!lane || !isLane(lane)) return { code: 2, data: {}, human: "usage: autopilot lane run <lane> [--shadow]" };
    const r = await runLane(stateDir, lane, deps, {
      shadow: flags.shadow === "1",
      product: flags.product || undefined,
    });
    return {
      code: 0,
      data: { ...r },
      human: `lane ${lane}${r.shadow ? " (shadow)" : ""}: queued ${r.enqueued.length} ${r.enqueued.join(" ")}; skipped ${r.skipped.length}${r.errors.length ? `; ERRORS ${r.errors.join("; ")}` : ""}`,
    };
  }
  if (cmd === "dispatch") {
    const r = await dispatch(stateDir, deps, { dryRun: flags["dry-run"] === "1" });
    return {
      code: 0,
      data: { ...r },
      human: [
        `dispatch: started ${r.started.length}, held ${r.held.length}, dropped ${r.dropped.length}`,
        ...r.started.map((x) => `start ${x}`),
        ...r.held.map((x) => `held ${x}`),
        ...r.dropped.map((x) => `drop ${x}`),
        ...r.errors.map((x) => `ERROR ${x}`),
      ].join("\n"),
    };
  }
  if (cmd === "reap") {
    const r = await reap(stateDir, deps);
    return {
      code: 0,
      data: { ...r },
      human: `reap: ended ${r.ended.length}, expired ${r.expired.length}, breakers ${r.breakers.length}; fresh ${JSON.stringify(r.fresh)}`,
    };
  }
  if (cmd === "fleet" && sub === "status") {
    const f = join(fleetDir(stateDir), "status.json");
    const data = existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>) : {};
    return { code: 0, data, human: JSON.stringify(data, null, 2) };
  }
  if (cmd === "fleet" && sub === "manifest") {
    if (flags.repo && flags.product) {
      const pm = await productManifest(
        flags.product,
        flags.repo,
        h.scriptsDir,
        !!h.products[flags.product]?.platform,
        schedule,
      );
      return { code: 0, data: { product: flags.product, ...pm }, human: JSON.stringify(pm, null, 2) };
    }
    const m = await manifestFromScheduler(h, Date.now(), stateDir);
    if (flags.write === "1") writeManifest(stateDir, m);
    const n = Object.values(m.products).reduce((a, p) => a + p.entries.length, 0);
    return {
      code: 0,
      data: { ...m },
      human: `manifest: ${Object.keys(m.products).length} products, ${n} entries${flags.write === "1" ? " (written)" : ""}`,
    };
  }
  if (cmd === "fleet" && sub === "diff") {
    const since = flags.since ? Date.parse(flags.since) : Date.now() - 2 * 86_400_000;
    const jobsFile = flags["jobs-file"] || h.scheduler?.jobsFile || "/root/.hermes/cron/jobs.json";
    const exDb = flags["executions-db"] || join(jobsFile, "..", "executions.db");
    const r = shadowDiff(stateDir, jobsFile, exDb, since);
    const bad = r.rows.filter((x) => x.missed.length || x.extra.length || x.nextSame === false);
    return {
      code: 0,
      data: { ...r },
      human: [
        `ticks since ${new Date(since).toISOString()}: ${JSON.stringify(r.ticks)}`,
        `clean: ${JSON.stringify(r.clean)}`,
        ...bad.map(
          (x) =>
            `${x.product}/${x.job} [${x.lane}] legacy ${x.legacy} shadow ${x.shadow} missed ${x.missed.join(",") || "-"} extra ${x.extra.join(",") || "-"} next ${x.nextLegacy} vs ${x.nextFleet}`,
        ),
      ].join("\n"),
    };
  }
  return {
    code: 2,
    data: {},
    human:
      "usage: autopilot lane run <lane> [--shadow] | dispatch [--dry-run] | reap | fleet status | fleet manifest [--write] [--repo R --product P] | fleet diff [--since ISO]",
  };
}
