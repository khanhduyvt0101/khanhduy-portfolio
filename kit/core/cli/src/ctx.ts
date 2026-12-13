import type { Args } from "./args.ts";

/** What every command receives. */
export interface Ctx {
  args: Args;
  json: boolean;
  yes: boolean;
  dryRun: boolean;
  offline: boolean;
  /** Prints a line for people; silent with `--json`. */
  print(line: string): void;
}
