/**
 * `kit doctor` forge check (docs/standards/forge.md): the repo's forge answers with this machine's login, and branch
 * protection of the default branch requires the gate status (`kit/gate-full`, posted by `kit gate full`). Warnings
 * only: a repo without an origin on a forge (local path, none yet) is skipped; `--offline` skips it.
 */

import { gateContext } from "../forge/gate-status.ts";
import type { ForgeConfig } from "../forge/index.ts";
import { ForgeError, resolveRepo } from "../forge/index.ts";
import { openForge } from "../forge/open.ts";
import { git } from "../git.ts";
import type { Finding } from "./doctor.ts";

const TIMEOUT_MS = 20_000;

const within = <T>(p: Promise<T>, what: string): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(
        () => reject(new ForgeError("forge-error", `${what}: no answer in ${TIMEOUT_MS / 1000} s`)),
        TIMEOUT_MS,
      ).unref(),
    ),
  ]);

export interface ForgeCheckOptions {
  offline: boolean;
  env?: Record<string, string | undefined>;
  /** Tests: a driver factory instead of the real one. */
  open?: typeof openForge;
}

export async function checkForge(
  root: string,
  config: { forge?: ForgeConfig },
  findings: Finding[],
  o: ForgeCheckOptions,
): Promise<void> {
  if (o.offline) return;
  const origin = git(["remote", "get-url", "origin"], root);
  if (!origin.ok || !origin.out) return;
  const env = o.env ?? process.env;
  try {
    resolveRepo(origin.out, config.forge ?? {}, env);
  } catch {
    return; // a local path or bundle: no forge to ask
  }
  const required =
    config.forge?.requiredStatus === false ? null : (config.forge?.requiredStatus ?? gateContext("full"));
  let where = "";
  try {
    const driver = await (o.open ?? openForge)({ dir: root, env });
    where = `${driver.repo.base}/${driver.repo.owner}/${driver.repo.name}`;
    const info = await within(driver.repoInfo(), "repo info");
    findings.push({ id: "forge", severity: "info", message: `${driver.repo.kind} ${where} reachable` });
    if (!required) return;
    const branch = info.defaultBranch || "main";
    const p = await within(driver.branchProtection(branch), "branch protection").catch((error: unknown) => {
      if (!(error instanceof ForgeError)) throw error;
      findings.push({
        id: "forge-protection",
        severity: "warn",
        message: `${where}: cannot read the protection of ${branch}: ${error.message}`,
      });
      return null;
    });
    if (!p) return;
    if (!p.protected)
      findings.push({
        id: "forge-protection",
        severity: "warn",
        message: `${where}: ${branch} has no branch protection; require status ${required} (docs/standards/forge.md rule 3)`,
      });
    else if (!p.requiredContexts.includes(required))
      findings.push({
        id: "forge-protection",
        severity: "warn",
        message: `${where}: protection of ${branch} does not require ${required} (requires: ${p.requiredContexts.join(", ") || "no status"}); add it (docs/standards/forge.md rule 3)`,
      });
  } catch (error) {
    if (!(error instanceof ForgeError)) throw error;
    findings.push({
      id: "forge-unreachable",
      severity: "warn",
      message: `${where || origin.out.replace(/\/\/[^/@\s]+@/, "//***@")}: ${error.message} (\`kit forge auth\`)`,
    });
  }
}
