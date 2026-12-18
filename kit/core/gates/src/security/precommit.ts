#!/usr/bin/env bun
/**
 * Pre-commit secret check: the pinned gitleaks (tools.ts) over the staged changes, before they become a commit.
 * The full gate scans the commits again (gate-check.ts); this only stops a secret earlier, on the machine that typed
 * it. Same rules and allowlists as the gate: the repo's `.gitleaks.toml` / `.gitleaksignore`, else the kit default
 * (which skips the vendored `kit/`). Findings print rule, file and line, never the value. No scanner on this machine
 * = one warning line and the commit goes on (the gate still scans).
 *
 *   bun kit/core/gates/src/security/precommit.ts      (a product's hook; the kit's own: host/gates/src/security/...)
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitleaks } from "./scan.ts";
import { findTool } from "./tools.ts";

export function precommit(cwd: string, env: Record<string, string | undefined> = process.env): number {
  const bin = findTool("gitleaks", env);
  if (!bin) {
    console.error("pre-commit: gitleaks not installed here, staged changes not scanned (the gate still scans them)");
    return 0;
  }
  // git hands a partial or `commit -a` commit its own index: keep it, drop every other variable (no secrets)
  const pass = ["GIT_INDEX_FILE", "GIT_DIR", "GIT_WORK_TREE"].filter((k) => env[k]);
  const { findings, error } = gitleaks(bin, cwd, ["git", "--staged", "."], {
    run: (b, args, opts = {}) => {
      const home = opts.home ?? mkdtempSync(join(tmpdir(), "kit-gitleaks-"));
      const p = Bun.spawnSync([b, ...args], {
        cwd: opts.cwd,
        env: {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          HOME: home,
          LANG: "C.UTF-8",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "safe.directory",
          GIT_CONFIG_VALUE_0: "*",
          ...Object.fromEntries(pass.map((k) => [k, env[k] as string])),
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: opts.timeoutMs ?? 60_000,
      });
      if (!opts.home) rmSync(home, { recursive: true, force: true });
      return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
    },
  });
  if (error) {
    console.error(`pre-commit: ${error}; staged changes not scanned (the gate still scans them)`);
    return 0;
  }
  if (!findings.length) return 0;
  console.error("pre-commit: gitleaks found a secret in the staged changes (value not shown):");
  for (const f of findings) console.error(`  ${f.file}:${f.line} ${f.rule} (fingerprint ${f.fingerprint})`);
  console.error(
    "Remove it (and rotate it if it was real). A false positive: add its fingerprint to .gitleaksignore in the same commit.",
  );
  return 1;
}

if (import.meta.main) process.exit(precommit(process.cwd()));
