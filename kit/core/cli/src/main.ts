#!/usr/bin/env bun
/**
 * The kit CLI. `bun kit/core/cli/src/main.ts <command> [--json] [--yes] [--dry-run]`.
 * Contract: docs/ARCHITECTURE.md section 6. `kit schema --json` lists every command and option; `--help` prints usage.
 */
import { dropGitHookEnv } from "../../gates/src/git-env.ts";
import { settleLicenseRefresh } from "./license.ts";
import { toJson } from "./result.ts";
import { run } from "./run.ts";
import { settleTelemetry } from "./telemetry.ts";

// Run from a git hook, the CLI and every step it spawns must act on the directory they are in.
dropGitHookEnv();
// A pinned dispatch (KIT_PIN) runs only as that Kit revision: anything else exits 78 before doing anything.
(await import("../../gates/src/pin.ts")).assertPin(import.meta.dir);

// `kit channel <adapter> [args]`: the adapter's own argv, output and exit code (no CLI result envelope)
if (process.argv[2] === "channel") (await import("./channel.ts")).runChannel(process.argv.slice(3));

const argv = process.argv.slice(2);
const json = argv.includes("--json") && (!argv.includes("--") || argv.indexOf("--json") < argv.indexOf("--"));
const result = await run(argv, json);
if (json) console.log(toJson(result));
else {
  if (result.human) (result.status === "error" ? console.error : console.log)(result.human);
  if (result.status !== "ok" && result.next.length) console.log(`next: ${result.next.join(" ; ")}`);
}
await Promise.all([settleLicenseRefresh(), settleTelemetry()]);
process.exit(result.code);
