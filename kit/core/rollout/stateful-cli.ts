#!/usr/bin/env bun
/**
 * Stateful compose services whose pinned image is not the one running (deploy.md rule 17, README "Stateful services"):
 *   bun kit/core/rollout/stateful-cli.ts --service <svc> [--service <svc> ...] [--apply --state <dir>]
 *     [--max-down <seconds, 60>] [--docker <executable>] [-- <compose command, default: docker compose>]
 * The compose command is the product's own (e.g. `-- sh deploy/compose.sh production`, its wrapper with secrets);
 * the tool adds `config`, `ps`, `up -d --no-deps --no-build --pull never <svc>` to it.
 * Without --apply: one line per drifted service. With --apply (right after a verified backup, in the quiet hour):
 * recreate each one, healthy within --max-down or back on the image it ran (that pin is then not retried).
 * Exit codes: 0 nothing to do or all applied, 1 usage or tool failure, 3 drift left (check, or a pin that failed
 * before), 5 an apply was not healthy in time (rolled back or still down).
 */
import { spawnSync } from "node:child_process";
import { assertPin } from "../gates/src/pin.ts";
import { applyStateful, checkStateful, describeDrift } from "./src/stateful.ts";

// a pinned dispatch (KIT_PIN) runs only as that Kit revision (exit 78 otherwise)
assertPin(import.meta.dir);
const argv = process.argv.slice(2);
const dash = argv.indexOf("--");
const own = dash >= 0 ? argv.slice(0, dash) : argv;
const compose = dash >= 0 ? argv.slice(dash + 1) : ["docker", "compose"];
const values = (name: string) => own.flatMap((a, i) => (a === `--${name}` && own[i + 1] ? [own[i + 1] as string] : []));
const value = (name: string) => values(name)[0];
const usage =
  "usage: bun kit/core/rollout/stateful-cli.ts --service <svc> [--service <svc> ...] [--apply --state <dir>] [--max-down <s>] [--docker <exe>] [-- <compose command>]";
const services = values("service");
const apply = own.includes("--apply");
const maxDownS = Number(value("max-down") ?? 60);
if (!services.length || !compose.length || (apply && !value("state")) || !(maxDownS >= 5 && maxDownS <= 600)) {
  console.error(usage);
  process.exit(1);
}
const run = (cmd: string[]) => {
  const [program = "docker", ...args] = cmd;
  const r = spawnSync(program, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ?? "") };
};
const opts = {
  compose,
  services,
  run,
  maxDownS,
  stateDir: value("state"),
  log: (l: string) => console.log(l),
  ...(value("docker") ? { docker: value("docker") as string } : {}),
};
try {
  if (!apply) {
    const drift = await checkStateful(opts);
    for (const d of drift) console.log(describeDrift(d));
    if (!drift.length) console.log(`stateful: ${services.join(", ")} run their pinned images`);
    process.exit(drift.length ? 3 : 0);
  }
  const results = await applyStateful(opts);
  if (!results.length) console.log(`stateful: ${services.join(", ")} run their pinned images`);
  if (results.some((r) => r.outcome === "rolled-back" || r.outcome === "failed")) process.exit(5);
  process.exit(results.some((r) => r.outcome === "skipped-failed-before") ? 3 : 0);
} catch (e) {
  console.error(`stateful: ${(e as Error).message}`);
  process.exit(1);
}
