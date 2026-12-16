/**
 * Stateful Docker Compose services (databases, caches) and their pinned image. A release recreates only its own
 * app services (`up --no-deps <app>`), so a changed image pin of the database (a patch tag, a digest, a new base OS)
 * is never applied: the running container keeps the old image while the repo says it is patched (deploy.md rule 17).
 * `checkStateful` lists such services; `applyStateful` recreates each one (pull if missing, `up -d --no-deps
 * --no-build`, wait healthy within `maxDownS`), switches back to the image it ran when the new one is not healthy in
 * time and remembers that pin as failed (`stateDir`), so a broken image costs one short outage, not one per night.
 * The caller runs it right after a verified backup in its quiet hour (the product's nightly backup job).
 * The compose command is the product's own (`compose`: e.g. its wrapper that injects secrets), never rebuilt here.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "./compose.ts";

export interface StatefulOptions {
  /** The product's compose command, argv without a subcommand (default `docker compose`). */
  compose: string[];
  services: string[];
  docker?: string;
  run: Runner;
  log?: (line: string) => void;
  /** Health budget per service (default 60 s, owner rule: downtime under a minute). */
  maxDownS?: number;
  /** Where failed pins are remembered (apply only). */
  stateDir?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface StatefulDrift {
  service: string;
  /** Image ref the compose file names (after interpolation). */
  pinned: string;
  /** Local image ID of `pinned`; "" when it is not pulled yet. */
  pinnedId: string;
  /** Image ref and ID of the running container ("" = no container). */
  runningRef: string;
  runningId: string;
}

const short = (id: string) => id.replace(/^sha256:/, "").slice(0, 12) || "none";

async function out(o: StatefulOptions, argv: string[]): Promise<string | null> {
  const r = await o.run(argv);
  return r.ok ? r.stdout.trim() : null;
}

/** Every listed service whose running container does not run the image its compose file pins. */
export async function checkStateful(o: StatefulOptions): Promise<StatefulDrift[]> {
  const docker = o.docker ?? "docker";
  const cfgText = await out(o, [...o.compose, "config", "--format", "json"]);
  if (cfgText === null) throw new Error("compose config failed (is the compose command and its environment right?)");
  const cfg = JSON.parse(cfgText) as { services?: Record<string, { image?: string }> };
  const drift: StatefulDrift[] = [];
  for (const service of o.services) {
    const pinned = cfg.services?.[service]?.image;
    if (!pinned) throw new Error(`service ${service}: not in the compose file or has no image`);
    const cid = ((await out(o, [...o.compose, "ps", "-a", "-q", service])) ?? "").split("\n")[0] ?? "";
    const pinnedId = (await out(o, [docker, "image", "inspect", "-f", "{{.Id}}", pinned])) ?? "";
    let runningRef = "";
    let runningId = "";
    if (cid) {
      const s = (await out(o, [docker, "inspect", "-f", "{{.Config.Image}} {{.Image}}", cid])) ?? "";
      [runningRef = "", runningId = ""] = s.split(" ");
    }
    if (!cid || runningId !== pinnedId || runningRef !== pinned)
      drift.push({ service, pinned, pinnedId, runningRef, runningId });
  }
  return drift;
}

export const describeDrift = (d: StatefulDrift) =>
  `stateful ${d.service}: running ${d.runningRef || "nothing"}@${short(d.runningId)} -> pinned ${d.pinned}@${d.pinnedId ? short(d.pinnedId) : "not pulled"}`;

export interface ApplyResult {
  service: string;
  outcome: "applied" | "rolled-back" | "skipped-failed-before" | "failed";
  downS: number;
}

/** Container health: "healthy", "unhealthy", "starting", or "running"/"exited" for one without a healthcheck. */
async function health(o: StatefulOptions, service: string): Promise<string> {
  const docker = o.docker ?? "docker";
  const cid = ((await out(o, [...o.compose, "ps", "-a", "-q", service])) ?? "").split("\n")[0] ?? "";
  if (!cid) return "none";
  return (
    (await out(o, [
      docker,
      "inspect",
      "-f",
      "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}",
      cid,
    ])) ?? "none"
  );
}

async function upAndWait(o: StatefulOptions, service: string, force: boolean): Promise<{ ok: boolean; downS: number }> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const t0 = now();
  const up = await o.run([
    ...o.compose,
    "up",
    "-d",
    "--no-deps",
    "--no-build",
    "--pull",
    "never",
    ...(force ? ["--force-recreate"] : []),
    service,
  ]);
  if (!up.ok) return { ok: false, downS: (now() - t0) / 1000 };
  const deadline = t0 + (o.maxDownS ?? 60) * 1000;
  while (now() < deadline) {
    const h = await health(o, service);
    if (h === "healthy" || h === "running") return { ok: true, downS: Math.round((now() - t0) / 100) / 10 };
    await sleep(500);
  }
  return { ok: false, downS: Math.round((now() - t0) / 100) / 10 };
}

const failedFile = (dir: string, service: string) =>
  join(dir, `stateful-${service.replace(/[^A-Za-z0-9_.-]/g, "_")}.failed`);

/** Recreate every drifted service on its pinned image; see the file comment for the safety rules. */
export async function applyStateful(o: StatefulOptions): Promise<ApplyResult[]> {
  const docker = o.docker ?? "docker";
  const log = o.log ?? (() => {});
  if (!o.stateDir) throw new Error("apply needs a state dir (failed pins are remembered there)");
  mkdirSync(o.stateDir, { recursive: true });
  const results: ApplyResult[] = [];
  for (let d of await checkStateful(o)) {
    log(describeDrift(d));
    if (!d.pinnedId) {
      if (!(await o.run([docker, "pull", d.pinned])).ok) {
        log(`stateful ${d.service}: pull of ${d.pinned} failed: nothing changed`);
        results.push({ service: d.service, outcome: "failed", downS: 0 });
        continue;
      }
      d = { ...d, pinnedId: (await out(o, [docker, "image", "inspect", "-f", "{{.Id}}", d.pinned])) ?? "" };
    }
    const marker = failedFile(o.stateDir, d.service);
    if (existsSync(marker) && readFileSync(marker, "utf8").trim() === d.pinnedId) {
      log(`stateful ${d.service}: ${d.pinned}@${short(d.pinnedId)} failed before: not retried until the pin changes`);
      results.push({ service: d.service, outcome: "skipped-failed-before", downS: 0 });
      continue;
    }
    const r = await upAndWait(o, d.service, false);
    if (r.ok) {
      log(`stateful ${d.service}: applied ${d.pinned}@${short(d.pinnedId)}, healthy after ${r.downS} s`);
      results.push({ service: d.service, outcome: "applied", downS: r.downS });
      continue;
    }
    writeFileSync(marker, `${d.pinnedId}\n`);
    if (!d.runningId) {
      log(`stateful ${d.service}: not healthy within ${o.maxDownS ?? 60} s and no earlier image to go back to`);
      results.push({ service: d.service, outcome: "failed", downS: r.downS });
      continue;
    }
    // back to the image it ran: point the pinned ref at it for one recreate, then give the ref back to the new image
    log(`stateful ${d.service}: not healthy within ${o.maxDownS ?? 60} s: back to ${short(d.runningId)}`);
    await o.run([docker, "tag", d.runningId, d.pinned]);
    const back = await upAndWait(o, d.service, true);
    await o.run([docker, "tag", d.pinnedId, d.pinned]);
    log(
      `stateful ${d.service}: ${back.ok ? `healthy again on the earlier image after ${back.downS} s` : "STILL NOT HEALTHY"}`,
    );
    results.push({ service: d.service, outcome: back.ok ? "rolled-back" : "failed", downS: r.downS + back.downS });
  }
  return results;
}
