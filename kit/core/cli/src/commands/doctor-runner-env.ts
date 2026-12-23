import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "./doctor.ts";

/**
 * security.md rule 13 + autopilot.md: the runner reads the owner levers (`KIT_CONTAINED_UNBOXED`, a `job:<id>` only
 * from the LAST file) ONLY from the files named in `KIT_ENV_FILES`, never from the sourced environment. The host shims
 * `kit-fleet` writes set it; a unit or script a product writes itself (an incident responder, a dispatch wrapper)
 * that starts runs of the runner without it runs every job boxed, whatever its lever says, and nothing reports it.
 */

/** Runner commands that start (or wait to start) agent runs: only these read the lever. */
const VERBS = "run|retry|trigger|listen";
const RUNNER: RegExp[] = [
  // bun kit/core/autopilot/src/main.ts run <job> (shell), or "…/main.ts", "run" (argv lists in Python/TS)
  new RegExp(`autopilot/src/main\\.ts["']?(?:\\s*,\\s*["']|\\s+)(?:${VERBS})\\b`),
  // the package script `autopilot` (= the runner) and the pinned launcher without --kit-path (= the runner)
  new RegExp(`\\bbun\\s+run\\s+autopilot\\s+(?:${VERBS})\\b`),
  new RegExp(`\\bkit-release\\s+exec\\b(?:(?!--kit-path)[^\\n])*?\\s--\\s+(?:${VERBS})\\b`),
];
/** Files that can start a process: units, shell, Python; extensionless files only in the usual script dirs. */
const CANDIDATE = /(\.(service|sh|bash|py)$)|(^|\/)(ops|scripts|bin|infra|deploy)\/[^./]+$/;
const SKIP = /^(kit|\.kit|\.agents|node_modules|vendor)\/|(^|\/)node_modules\/|\.test\.|(^|\/)tests?\//;

/** Lines without comments, with shell/unit line continuations joined (`\` at the end of a line). */
function code(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = /^\s*[#;]/.test(raw) ? "" : raw;
    if (/\\\s*$/.test(line)) {
      cur += `${line.replace(/\\\s*$/, "")} `;
      continue;
    }
    out.push(cur + line);
    cur = "";
  }
  if (cur) out.push(cur);
  return out;
}

/** Env files the file loads: `EnvironmentFile=[-]/x`, `. /x`, `source /x` (quotes dropped; `$HOME` kept as text). */
function sourced(lines: string[]): string[] {
  const files: string[] = [];
  for (const line of lines) {
    const unit = /^\s*EnvironmentFile=-?(\S+)/.exec(line);
    if (unit?.[1]) files.push(unit[1]);
    for (const m of line.matchAll(/(?:^|[;&|(]\s*|\s)(?:\.|source)\s+["']?([~$/][^\s"';)]+)/g))
      if (m[1] && /(\.env|\/env|autopilot[^/]*)$/.test(m[1])) files.push(m[1]);
  }
  return files;
}

/** The literal value of `KIT_ENV_FILES=` (unit `Environment=`, shell assignment, `-E`/`--setenv`), or a marker. */
function envFilesOf(lines: string[]): { value: string | null; passed: boolean } {
  let value: string | null = null;
  let passed = false;
  for (const line of lines) {
    for (const m of line.matchAll(/\bKIT_ENV_FILES=("([^"]*)"|'([^']*)'|[^\s"';]*)/g)) {
      const v = m[2] ?? m[3] ?? m[1] ?? "";
      if (/^\$\{?KIT_ENV_FILES\b/.test(v)) passed = true;
      else if (v.trim()) value = v.trim();
    }
    // handed through from a caller that has it (`-E KIT_ENV_FILES`, `${KIT_ENV_FILES:?}` guard)
    if (/(?:-E|--setenv)[ =]KIT_ENV_FILES(?:\s|$)|\$\{KIT_ENV_FILES:[?]/.test(line)) passed = true;
  }
  return { value, passed };
}

/**
 * `autopilot-env-files` (error): a tracked unit/script that starts runs of the runner without `KIT_ENV_FILES`, or
 * whose list does not end with the last env file it sources (the product's own file, the only one a `job:<id>` lever
 * may sit in). `autopilot-env-production` (warn): no `KIT_AUTOPILOT_ENV` (the host shims export it before the env
 * files: without it run events never reach the hub unless the env file sets it).
 */
export function checkRunnerEnvFiles(root: string, files: string[], findings: Finding[]): void {
  for (const path of files) {
    if (SKIP.test(path) || !CANDIDATE.test(path)) continue;
    let text: string;
    try {
      if (statSync(join(root, path)).size > 512 * 1024) continue;
      text = readFileSync(join(root, path), "utf8");
    } catch {
      continue;
    }
    if (!/autopilot|kit-release/.test(text)) continue;
    const lines = code(text);
    if (!lines.some((l) => RUNNER.some((re) => re.test(l)))) continue;
    const { value, passed } = envFilesOf(lines);
    const loads = sourced(lines);
    if (!value && !passed) {
      findings.push({
        id: "autopilot-env-files",
        severity: "error",
        path,
        message: `starts Kit autopilot runs without KIT_ENV_FILES: the runner reads its levers (KIT_CONTAINED_UNBOXED, job:<id>) only from those files, so every job here runs boxed. Set KIT_ENV_FILES=<the env files it loads, colon-separated, the product's own file last>${loads.length ? ` (${loads.join(":")})` : ""}, as the host shim does`,
      });
      continue;
    }
    const last = loads.at(-1);
    const listed = value?.split(":").filter(Boolean) ?? [];
    if (value && last && !/\$/.test(value + last) && listed.at(-1) !== last)
      findings.push({
        id: "autopilot-env-files",
        severity: "error",
        path,
        message: `KIT_ENV_FILES ends with ${listed.at(-1) ?? "(nothing)"}, but the last env file it loads is ${last}: a job:<id> lever is read only from the last listed file (the product's own)`,
      });
    if (!lines.some((l) => /\bKIT_AUTOPILOT_ENV=\S/.test(l)))
      findings.push({
        id: "autopilot-env-production",
        severity: "warn",
        path,
        message:
          "starts Kit autopilot runs without KIT_AUTOPILOT_ENV (the host shim exports it, e.g. production, before the env files): unless an env file sets it, its runs stay off the hub",
      });
  }
}
