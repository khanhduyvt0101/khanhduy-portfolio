/**
 * Edit and pre-commit format hook: Biome formats the files and applies the safe fixes of the bug-catching rules.
 * Takes the files as arguments (lefthook pre-commit passes the staged files), or a JSON payload on stdin with
 * `tool_input.file_path` (agent tools that run a command after a file edit). Runs only when the repo root (cwd) has
 * `biome.json(c)`. Never blocks: every failure is silent.
 */
import { existsSync } from "node:fs";

const FORMATTABLE = /\.(ts|tsx|js|jsx|mjs|cjs|json|jsonc|css)$/;

try {
  // Only in a repo that configures Biome: without a config it would reformat whole files to Biome's defaults.
  const configured = existsSync("biome.json") || existsSync("biome.jsonc");
  const args = process.argv.slice(2);
  const named = args.length
    ? args
    : [(JSON.parse(await Bun.stdin.text()) as { tool_input?: { file_path?: string } }).tool_input?.file_path ?? ""];
  const files = named.filter(
    (file) =>
      file && FORMATTABLE.test(file) && existsSync(file) && !`/${file.replaceAll("\\", "/")}`.includes("/kit/core/"),
  );
  if (configured && files.length) {
    Bun.spawnSync(
      ["bunx", "biome", "check", "--write", "--no-errors-on-unmatched", "--files-ignore-unknown=true", ...files],
      {
        stdout: "ignore",
        stderr: "ignore",
      },
    );
  }
} catch {
  // A formatter must never stop the work.
}
process.exit(0);
