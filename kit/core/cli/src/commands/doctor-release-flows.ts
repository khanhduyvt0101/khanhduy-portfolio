/**
 * Release checks of `kit doctor` (release-contract.md rules 9-10):
 *   release-inputs-missing  a workspace package a Worker's code imports (import graph from `workerEntries`) is not in
 *                           its declared `workerInputs` / `sharedInputs` (`packages/server/scripts/lib/worker-inputs.ts`):
 *                           a change there would not redeploy that Worker by the hand list (the release adds it, the
 *                           list should say so too).
 *   release-smoke-missing   the product has sign-in or payments (auth / billing dependency) but declares no
 *                           `release.smoke` flows: a release is proven by HTTP health only.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tryReadJson } from "../fsx.ts";
import type { Finding } from "./doctor.ts";
import editionDependencies from "./release-smoke-dependencies.json" with { type: "json" };

export const WORKER_INPUTS = "packages/server/scripts/lib/worker-inputs.ts";
/** Dependencies that mean accounts or payments (a critical flow exists). */
const AUTH_OR_BILLING =
  /^(better-auth|@better-auth\/.*|next-auth|@auth\/.*|lucia|@clerk\/.*|stripe|@stripe\/.*|@kit\/billing|@polar-sh\/.*|@lemonsqueezy\/.*)$/;

/** package.json files of the repo root and its first two workspace levels (packages/*, apps/*). */
function packageJsons(root: string): string[] {
  const out = [join(root, "package.json")];
  for (const dir of ["packages", "apps"]) {
    const base = join(root, dir);
    if (!existsSync(base)) continue;
    for (const e of readdirSync(base, { withFileTypes: true }))
      if (e.isDirectory() && existsSync(join(base, e.name, "package.json")))
        out.push(join(base, e.name, "package.json"));
  }
  return out;
}

/** The auth/billing dependency names the product uses (empty = no critical flow to declare). */
export function criticalDeps(root: string, extraDependencies: readonly string[] = editionDependencies): string[] {
  const names = new Set<string>();
  const extra = new Set(extraDependencies);
  for (const file of packageJsons(root)) {
    const pkg = tryReadJson<Record<string, Record<string, string> | undefined>>(file);
    for (const k of ["dependencies", "devDependencies"])
      for (const name of Object.keys(pkg?.[k] ?? {}))
        if (AUTH_OR_BILLING.test(name) || extra.has(name)) names.add(name);
  }
  return [...names].sort();
}

export async function checkReleaseFlows(
  root: string,
  release: { smoke?: { flows?: unknown[] } } | undefined,
  findings: Finding[],
  extraDependencies: readonly string[] = editionDependencies,
): Promise<void> {
  const file = join(root, WORKER_INPUTS);
  // loaded only here: a platform install has no rollout module (install-shape.test.ts)
  const graph = existsSync(file) ? await import("../../../rollout/src/import-graph.ts").catch(() => null) : null;
  if (graph) {
    const { importClosure, missingInputs } = graph;
    const mod = (await import(file).catch(() => ({}))) as {
      workerInputs?: Record<string, string[]>;
      workerEntries?: Record<string, string[]>;
      sharedInputs?: string[];
    };
    if (!mod.workerEntries)
      findings.push({
        id: "release-inputs-missing",
        severity: "warn",
        path: WORKER_INPUTS,
        message:
          "no workerEntries export: the Workers' inputs are a hand list only (export the entry files so the release derives them from the import graph)",
      });
    else
      for (const [kind, entries] of Object.entries(mod.workerEntries)) {
        const declared = [...(mod.workerInputs?.[kind] ?? []), ...(mod.sharedInputs ?? [])];
        const missing = missingInputs(declared, importClosure(entries, root).packages);
        if (missing.length)
          findings.push({
            id: "release-inputs-missing",
            severity: "error",
            path: WORKER_INPUTS,
            message: `${kind} imports ${missing.join(", ")}, which workerInputs.${kind} does not list (a change there must redeploy ${kind})`,
          });
      }
  }
  const deps = criticalDeps(root, extraDependencies);
  if (deps.length && !release?.smoke?.flows?.length)
    findings.push({
      id: "release-smoke-missing",
      severity: "warn",
      path: "kit.config.ts",
      message: `sign-in or payments (${deps.join(", ")}) but no release.smoke flows: declare 1-3 critical flows (sign-in, sign-up, checkout start) run after every release (release-contract.md rule 9)`,
    });
}
