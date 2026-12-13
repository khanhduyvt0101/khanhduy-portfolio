/**
 * git exports GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE and friends to the hooks it runs. A child that inherits them
 * and runs `git` in another directory (a test fixture, a temp clone) then acts on the repository that fired the
 * hook, not on the one it is in. Everything the kit spawns gets an environment without them.
 */
const HOOK_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_PREFIX",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_QUARANTINE_PATH",
  "GIT_NAMESPACE",
];

/** Remove git's hook variables from this process, so every later spawn starts clean. */
export function dropGitHookEnv(env: Record<string, string | undefined> = process.env): void {
  for (const name of HOOK_VARS) delete env[name];
}

/**
 * Environment for a child process, without git's hook variables. Bun children inherit the native environment when
 * no `env` is given, and deleting from `process.env` does not change that: always pass this (or a spread of
 * `process.env` after `dropGitHookEnv()`) when spawning.
 */
export function gitEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, ...extra };
  dropGitHookEnv(env);
  return env;
}
