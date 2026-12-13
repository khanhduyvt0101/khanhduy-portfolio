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
    rest: cut < 0 ? [] : argv.slice(cut + 1),
  };
}

export const splitToolsets = (s: string): string[] =>
  s
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
