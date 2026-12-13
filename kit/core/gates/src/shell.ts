/** Running a command line that comes from configuration, on any OS. */

const WINDOWS = process.platform === "win32";

/** argv that runs `command` through the platform shell: `sh -c` on POSIX, `cmd /d /s /c` on Windows. */
export function shellArgv(command: string, windows = WINDOWS): string[] {
  return windows ? ["cmd.exe", "/d", "/s", "/c", command] : ["sh", "-c", command];
}

/** Quotes one argument (a file path) for the platform shell. */
export function quoteArg(value: string, windows = WINDOWS): string {
  return windows ? `"${value.replaceAll('"', '""')}"` : `'${value.replaceAll("'", "'\\''")}'`;
}

type SpawnOptions = Omit<NonNullable<Parameters<typeof Bun.spawn>[1]>, "stdin" | "stdout" | "stderr" | "cmd">;

/**
 * Bun.spawn of `command` through the platform shell, stdout piped, stdin and stderr ignored. On Windows Bun would escape
 * every `"` of the line as `\"`, which cmd.exe hands on unchanged (a quoted path or a `bun -e "..."` step would break),
 * so the line goes to cmd.exe as written: verbatim, wrapped in the one pair of quotes that `/s` strips.
 */
export function spawnShell(
  command: string,
  options: SpawnOptions,
  windows = WINDOWS,
): Bun.Subprocess<"ignore", "pipe", "ignore"> {
  const io = { stdin: "ignore", stdout: "pipe", stderr: "ignore" } as const;
  if (!windows) return Bun.spawn(shellArgv(command, false), { ...options, ...io });
  const argv = ["cmd.exe", "/d", "/s", "/c", `"${command}"`];
  return Bun.spawn(argv, { ...options, ...io, windowsVerbatimArguments: true });
}
