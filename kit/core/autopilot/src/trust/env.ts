import { resolve } from "node:path";

/**
 * What a command running in an untrusted run's worktree may see of the runner's environment (standard `security.md`
 * rule 9): the gate, git hooks and installs there run code the session wrote, so they get these names only, never a
 * token. Anything else a gate really needs is named in `autopilot.security.treeEnv`.
 */
export const TREE_ENV: readonly string[] = [
  // the machine and the user
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TERM",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "CI",
  // network setup and trust roots
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  // toolchains
  "JAVA_HOME",
  "ANDROID_HOME",
  "ANDROID_SDK_ROOT",
  "DEVELOPER_DIR",
  "BUN_INSTALL",
  "GOPATH",
  "GOCACHE",
  "CARGO_HOME",
  "RUSTUP_HOME",
  // the host's gate policy (`/etc/kit/host.env` names, build queue client): no credential among them
  "KIT_HOST_ENV",
  "KIT_HOST_CAPS",
  "KIT_GATE_OFFLOAD",
  "KIT_GATE_OFFLOAD_CHECK",
  "KIT_GATE_REQUIRE_COMPLETE",
  "KIT_GATE_CALLER_STEPS",
  "RUN_HEAVY",
  "RUN_HEAVY_QUEUE_WAIT",
  "BUILD_RUN_CONF",
  // git identity and config files (credentials live in files, never in this list)
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  // the run's own facts
  "KIT_RUN_ID",
  "KIT_PRODUCT",
  "KIT_JOB",
  "KIT_RUN_PROFILE",
  "KIT_RUN_TRUST",
  // the dispatcher's Kit pin (a commit and its install dir): the runner's own CLI keeps refusing other revisions
  "KIT_PIN",
  "KIT_HOME",
];

/** The environment of a command in an untrusted run's worktree: allowed names only, plus what the caller sets. */
export function treeEnv(
  env: Record<string, string | undefined>,
  extra: readonly string[] = [],
  set: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of [...TREE_ENV, ...extra]) {
    const v = env[name];
    if (typeof v === "string") out[name] = v;
  }
  for (const [k, v] of Object.entries(env)) if (k.startsWith("LC_") && typeof v === "string") out[k] = v;
  // a proxy URL with a login in it is a credential
  for (const k of Object.keys(out)) if (/proxy$/i.test(k) && /\/\/[^/]*@/.test(out[k] ?? "")) delete out[k];
  return { ...out, ...set };
}

/**
 * `KIT_GATE_REQUIRE_COMPLETE` of a command in an untrusted run's worktree: "1" (a gate there must cover the change),
 * unless the runner's own call says "0". Its run-branch push does: the push's pre-push hook runs the product's fast
 * gate as a pre-check after the runner's complete gate judged this tree, and a fast gate with no step for the change
 * (blog content, store metadata) failed finished, gated runs as runner_error ("gate fast checked nothing").
 */
export const gateCompleteness = (set: Record<string, string | undefined> = {}): "0" | "1" =>
  set.KIT_GATE_REQUIRE_COMPLETE === "0" ? "0" : "1";

/** Is `dir` the worktree `tree` or inside it. */
export function inside(dir: string, tree: string): boolean {
  const d = resolve(dir);
  const t = resolve(tree);
  return d === t || d.startsWith(`${t}/`) || d.startsWith(`${t}\\`);
}
