import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Exec } from "./types.ts";

/**
 * Host release hooks: after every successful release (the runner's deploy, or `record --release R --commit SHA`)
 * the runner runs each executable file in the hooks dir (`KIT_RELEASE_HOOKS_DIR`, default `/etc/kit/release-hooks.d`)
 * in name order, with `<product> <commit> <release>` as arguments and the same values in `KIT_RELEASE_PRODUCT`,
 * `KIT_RELEASE_COMMIT`, `KIT_RELEASE_VERSION`. Typical use: the operator rebuilds something that must follow every
 * release (a support assistant's knowledge base, a status page). A hook should only queue its work and return; it
 * gets `KIT_RELEASE_HOOK_TIMEOUT_S` seconds (default 60). A missing dir means no hooks. A failing or slow hook is
 * reported in the result and never fails the release.
 */
export const DEFAULT_HOOKS_DIR = "/etc/kit/release-hooks.d";

export interface HookResult {
  hook: string;
  code: number;
  detail: string;
}

export function releaseHooks(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => !n.startsWith(".") && !n.endsWith("~"))
    .sort()
    .map((n) => join(dir, n))
    .filter((f) => {
      try {
        const st = statSync(f);
        return st.isFile() && (st.mode & 0o111) !== 0;
      } catch {
        return false;
      }
    });
}

export async function runReleaseHooks(
  exec: Exec,
  r: { product: string; commit: string; release: string; cwd?: string },
  env: Record<string, string | undefined> = process.env,
): Promise<HookResult[]> {
  const out: HookResult[] = [];
  try {
    // the host's hooks never run from a test suite (bun test sets NODE_ENV=test) unless a test names its own dir
    const dir = env.KIT_RELEASE_HOOKS_DIR?.trim() || (process.env.NODE_ENV === "test" ? "" : DEFAULT_HOOKS_DIR);
    if (!dir) return out;
    const timeoutS = Number(env.KIT_RELEASE_HOOK_TIMEOUT_S) > 0 ? Number(env.KIT_RELEASE_HOOK_TIMEOUT_S) : 60;
    for (const hook of releaseHooks(dir)) {
      const res = await exec([hook, r.product, r.commit, r.release], {
        cwd: r.cwd,
        timeoutS,
        env: { KIT_RELEASE_PRODUCT: r.product, KIT_RELEASE_COMMIT: r.commit, KIT_RELEASE_VERSION: r.release },
      }).catch((e: unknown) => ({ code: -1, stdout: "", stderr: String(e) }));
      out.push({ hook, code: res.code, detail: (res.stderr || res.stdout).trim().slice(-300) });
    }
  } catch (e) {
    out.push({ hook: "(hooks dir)", code: -1, detail: String(e).slice(0, 300) });
  }
  return out;
}
