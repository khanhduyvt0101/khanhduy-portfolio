/**
 * Shared flag parsing of the agent drivers in this folder. The runner fills the placeholders of
 * `autopilot.agent.command` shell-quoted; an empty `{model}` / `{effort}` / `{profile}` arrives as an empty value.
 * Everything after `--` is passed to the agent CLI unchanged (an owner's extra flags).
 */
export function driverArgs(argv: string[]) {
  const cut = argv.indexOf("--");
  const own = cut < 0 ? argv : argv.slice(0, cut);
  const flags: Record<string, string> = {};
  for (let i = 0; i < own.length; i++) {
    const k = own[i] ?? "";
    if (!k.startsWith("--")) throw new Error(`driver: unexpected argument ${k}`);
    flags[k.slice(2)] = own[++i] ?? "";
  }
  if (!flags["prompt-file"]) throw new Error("driver: --prompt-file is required");
  return {
    promptFile: flags["prompt-file"],
    usageFile: flags["usage-file"] ?? "",
    maxTurns: flags["max-turns"] ?? "",
    maxBudgetUsd: flags["max-budget-usd"] ?? "",
    model: flags.model ?? "",
    effort: flags.effort ?? "",
    profile: flags.profile ?? "",
    toolsets: flags.toolsets ?? "",
    /** how the login is paid (Claude Code: `plan` = subscription, the CLI's cost is a list-price estimate) */
    cost: flags.cost ?? "",
    rest: cut < 0 ? [] : argv.slice(cut + 1),
  };
}

export const splitToolsets = (s: string): string[] =>
  s
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

/**
 * The run's capability profile (decision layer, standard `security.md`): the runner sets `KIT_RUN_PROFILE` from the
 * trust of the run's inputs. Unset = `operator` (a session started by hand). Any other value is refused: the driver
 * must not start an agent with power it cannot name (exit `PROFILE_EXIT`, fail closed).
 */
export type RunProfile = "operator" | "contained" | "reader";
export const PROFILE_EXIT = 78;
export function runProfile(env: Record<string, string | undefined> = process.env): RunProfile {
  const v = env.KIT_RUN_PROFILE;
  if (v === undefined) return "operator";
  if (v === "operator" || v === "contained" || v === "reader") return v;
  throw new Error(`driver: unknown KIT_RUN_PROFILE ${JSON.stringify(v.slice(0, 40))}: refusing to start (fail closed)`);
}

/** `runProfile` for a driver's main: an unknown profile prints why and exits `PROFILE_EXIT` before any CLI starts. */
export function runProfileOrExit(): RunProfile {
  return orExit(() => runProfile());
}

/** Run a profile check; a refusal prints why and exits `PROFILE_EXIT` before any agent CLI starts. */
export function orExit<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    console.error(String((e as Error).message));
    process.exit(PROFILE_EXIT);
  }
}

/** Owner flags after `--` that would widen a restricted session: refused for contained and reader runs. */
const WIDENING =
  /^(-c|--config|--add-dir|--sandbox|-s|--dangerously|--full-auto|--yolo|--profile|-p|--settings|--setting-sources|--permission-mode|--allowedTools|--allowed-tools|--tools|--mcp-config|--add-dir|--search)/;

/**
 * The owner's extra flags (`rest`) for this profile: all of them for operator runs; for a restricted run the same
 * list unless one could widen the session (config, sandbox, settings, tools, dirs), which fails closed.
 */
export function restFor(rest: string[], profile: RunProfile): string[] {
  if (profile === "operator") return rest;
  const bad = rest.find((r) => WIDENING.test(r));
  if (bad) throw new Error(`driver: extra flag ${bad} is not allowed in a ${profile} run (fail closed)`);
  return rest;
}

/** A settings/profile file a restricted run may load: an absolute path outside the working tree (the session can write there). */
export function trustedFile(path: string, profile: RunProfile, cwd = process.cwd()): string {
  if (!path || profile === "operator") return path;
  const abs = path.startsWith("/");
  const inside = abs && (path === cwd || path.startsWith(`${cwd.replace(/\/$/, "")}/`));
  if (!abs || inside)
    throw new Error(`driver: profile file ${path} is inside the working tree: not loaded in a ${profile} run`);
  return path;
}
