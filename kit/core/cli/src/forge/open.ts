import { join } from "node:path";
import { loadConfig } from "../config.ts";
import { git } from "../git.ts";
import { type Fetch, ForgejoDriver } from "./forgejo.ts";
import { GitHubDriver, type Run, runGh } from "./github.ts";
import { type Driver, type ForgeConfig, ForgeError, forgeToken, resolveRepo } from "./index.ts";

export interface OpenOptions {
  /** Checkout whose `origin` (and `kit.config.ts` `forge`) picks the repo. */
  dir: string;
  /** Act on this repo URL instead of the checkout's origin (host scripts without a checkout). */
  repoUrl?: string;
  env?: Record<string, string | undefined>;
  fetch?: Fetch;
  run?: Run;
}

/** The driver for a checkout or a repo URL. */
export async function openForge(o: OpenOptions): Promise<Driver> {
  const env = o.env ?? process.env;
  let remote = o.repoUrl ?? "";
  let config: ForgeConfig = {};
  if (!remote) {
    const origin = git(["remote", "get-url", "origin"], o.dir);
    if (!origin.ok) throw new ForgeError("no-remote", `no origin remote in ${o.dir} (or pass --repo <url>)`);
    remote = origin.out;
    const top = git(["rev-parse", "--show-toplevel"], o.dir);
    const root = top.ok ? top.out : o.dir;
    const loaded = await loadConfig(root);
    config = (loaded.config as { forge?: ForgeConfig }).forge ?? {};
    if (loaded.error && !config.kind) config = {};
  }
  const repo = resolveRepo(remote, config, env);
  if (repo.kind === "github") return new GitHubDriver(repo, o.run ?? runGh(o.dir, env), Boolean(o.repoUrl));
  return new ForgejoDriver(repo, forgeToken(repo.base, env), o.fetch);
}

/** Path of this CLI, for commands built from configuration (`bun <path> forge ...`). */
export const CLI_MAIN = join(import.meta.dir, "..", "main.ts");
