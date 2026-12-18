import { COMMANDS, GLOBAL_OPTIONS } from "../args.ts";
import type { Ctx } from "../ctx.ts";
import { LICENSE_EXIT } from "../license.ts";
import { EXIT, ok, type Result } from "../result.ts";

/** `kit schema`: the command catalogue, so an agent never has to guess a flag. */
export async function schema(ctx: Ctx): Promise<Result> {
  for (const command of COMMANDS) ctx.print(`${command.usage}\n    ${command.summary}`);
  return ok(
    {
      run: "bun kit/core/cli/src/main.ts <command> [options]",
      commands: COMMANDS,
      globalOptions: GLOBAL_OPTIONS,
      output: { status: ["ok", "action_required", "error"], reason: "string", data: "object", next: "string[]" },
      exitCodes: {
        [EXIT.ok]: "ok (also action_required when an agent can continue on its own)",
        [EXIT.internal]: "internal error or wrong usage",
        [EXIT.login]: "login needed",
        [EXIT.human]: "a human must do something",
        [EXIT.confirm]: "confirmation needed: re-run with --yes",
        [EXIT.checks]: "checks failed",
        ...Object.fromEntries(
          Object.entries(LICENSE_EXIT).map(([state, code]) => [code, `licence: ${state} (edition licence check)`]),
        ),
        [EXIT.skip]: "skip: not done, nothing changed, safe to retry later (data.retryAfterS)",
      },
      schemas: ["manifest", "fleet", "changes", "release-note", "pack", "cli-output"].map(
        (name) => `kit/core/cli/schemas/${name}.schema.json`,
      ),
    },
    `${COMMANDS.length} commands; add --json for the full catalogue`,
  );
}
