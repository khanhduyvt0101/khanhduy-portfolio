#!/usr/bin/env bun
/**
 * The kit CLI. `bun kit/core/cli/src/main.ts <command> [--json] [--yes] [--dry-run]`.
 * Contract: docs/ARCHITECTURE.md section 6. `kit schema --json` lists every command and option; `--help` prints usage.
 */
import { dropGitHookEnv } from "../../gates/src/git-env.ts";
import { bool, COMMANDS, GLOBAL_OPTIONS, helpText, parseArgs, wantsHelp } from "./args.ts";
import { adopt } from "./commands/adopt.ts";
import { check } from "./commands/check.ts";
import { context } from "./commands/context.ts";
import { doctor } from "./commands/doctor.ts";
import { feedback } from "./commands/feedback.ts";
import { fleet } from "./commands/fleet.ts";
import { forge } from "./commands/forge.ts";
import { gate } from "./commands/gate.ts";
import { add, init } from "./commands/init.ts";
import { license, licenseAt } from "./commands/license.ts";
import { login, logout, seats } from "./commands/login.ts";
import { map } from "./commands/map.ts";
import { release } from "./commands/release.ts";
import { schema } from "./commands/schema.ts";
import { services } from "./commands/services.ts";
import { telemetry } from "./commands/telemetry.ts";
import { tools } from "./commands/tools.ts";
import { update } from "./commands/update.ts";
import type { Ctx } from "./ctx.ts";
import { refreshLicense, settleLicenseRefresh } from "./license.ts";
import { EXIT, fail, KitError, ok, type Result, toJson } from "./result.ts";
import { settleTelemetry } from "./telemetry.ts";

// Run from a git hook, the CLI and every step it spawns must act on the directory they are in.
dropGitHookEnv();

const HANDLERS: Record<string, (ctx: Ctx) => Promise<Result>> = {
  init,
  add,
  adopt,
  check,
  update,
  doctor,
  feedback,
  gate,
  license,
  login,
  logout,
  seats,
  map,
  release,
  context,
  fleet,
  forge,
  schema,
  services,
  telemetry,
  tools: (ctx) => tools(ctx),
};

async function run(argv: string[], json: boolean): Promise<Result> {
  try {
    if (wantsHelp(argv)) {
      const name = argv[0]?.startsWith("-") ? "" : (argv[0] ?? "");
      const spec = COMMANDS.find((c) => c.name === name);
      if (spec || !name)
        return ok(
          spec
            ? { command: spec, globalOptions: GLOBAL_OPTIONS }
            : { commands: COMMANDS, globalOptions: GLOBAL_OPTIONS },
          helpText(spec),
        );
    }
    const args = parseArgs(argv);
    const handler = HANDLERS[args.command];
    if (!handler) {
      const known = COMMANDS.map((c) => c.name).join(", ");
      return fail(
        args.command ? `unknown command "${args.command}" (known: ${known})` : `usage: kit <command> (${known})`,
        EXIT.internal,
        {},
        ["kit schema --json"],
      );
    }
    // With a licence configured, any command run online re-checks an hour-old good answer in the background.
    try {
      refreshLicense(licenseAt(args).config, { offline: bool(args, "offline") });
    } catch {
      // An invalid licence configuration is reported by the commands that check it.
    }
    return await handler({
      args,
      json,
      yes: bool(args, "yes"),
      dryRun: bool(args, "dry-run"),
      offline: bool(args, "offline"),
      print: (line) => {
        if (!json) console.log(line);
      },
    });
  } catch (error) {
    if (error instanceof KitError) return fail(error.message, error.code, error.data, error.next);
    return fail(`internal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  }
}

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
