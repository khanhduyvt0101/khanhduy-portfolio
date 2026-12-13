import { homedir, hostname, release, userInfo } from "node:os";
import { join } from "node:path";
import { tryReadJson } from "../fsx.ts";
import { ok, type Result } from "../result.ts";

type Finding = { id: string; severity: string; path?: string; message: string };

/** Things a support report must never carry, replaced by a placeholder. Longest first so a path wins over its parts. */
function secrets(root: string, env: NodeJS.ProcessEnv): [string, string][] {
  const user = (() => {
    try {
      return userInfo().username;
    } catch {
      return "";
    }
  })();
  const list: [string, string][] = [
    [root, "<repo>"],
    [homedir(), "<home>"],
    [hostname(), "<host>"],
    ...(user.length >= 3 ? [[user, "<user>"] as [string, string]] : []),
    // Any env value long enough to be a credential, a path or a URL (short ones are words like `production`).
    ...Object.values(env).flatMap((value): [string, string][] =>
      value && value.length >= 12 ? [[value, "<env>"]] : [],
    ),
  ];
  return list.filter(([value]) => value.length > 0).sort((a, b) => b[0].length - a[0].length);
}

/** `text` without env values, URLs, the host name, the user and any path outside the repo. */
export function scrub(text: string, root: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text.replaceAll(`${root}/`, "").replaceAll(`${root}\\`, "");
  for (const [value, mark] of secrets(root, env)) out = out.replaceAll(value, mark);
  return out
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`)>\]]+/gi, "<url>")
    .replace(/(^|[\s"'`(=:])(?:\/[\w.@+-]+){2,}\/?/g, "$1<path>")
    .replace(/\b[A-Za-z]:\\[^\s"'`]+/g, "<path>");
}

/**
 * `kit doctor --support`: what a maintainer needs to reproduce a report, as text to paste into a message. Holds the
 * OS, the Bun version, the kit's name, version and commit, the packs and modules, and the doctor findings. Never the
 * upstream URL, the product's name or domain, env values, host or user names, or paths outside the repo.
 */
export function supportReport(root: string, doctorResult: Result, env: NodeJS.ProcessEnv = process.env): Result {
  type Raw = {
    kind?: string;
    kit?: { version?: string; tagPrefix?: string; commit?: string };
    platforms?: Record<string, { version?: string }>;
    modules?: Record<string, { version?: string }>;
  };
  const manifest = tryReadJson<Raw>(join(root, ".kit", "manifest.json")) ?? {};
  const clean = (value: unknown) => scrub(String(value ?? ""), root, env);
  const findings = ((doctorResult.data.findings as Finding[] | undefined) ?? []).map((f) => ({
    id: f.id,
    severity: f.severity,
    ...(f.path ? { path: clean(f.path) } : {}),
    message: clean(f.message),
  }));
  const drift = Object.values(
    (doctorResult.data.modules ?? {}) as Record<string, { customized: number; deleted: number }>,
  );
  const data = {
    kit: {
      name: clean((manifest.kit?.tagPrefix ?? "").replace(/@$/, "")),
      version: clean(manifest.kit?.version),
      commit: clean(manifest.kit?.commit),
    },
    os: { platform: process.platform, release: release(), arch: process.arch },
    bun: Bun.version,
    kind: clean(manifest.kind ?? "product"),
    platforms: Object.fromEntries(Object.entries(manifest.platforms ?? {}).map(([id, p]) => [id, clean(p.version)])),
    modules: {
      installed: Object.keys(manifest.modules ?? {}),
      customizedFiles: drift.reduce((sum, m) => sum + m.customized, 0),
      deletedFiles: drift.reduce((sum, m) => sum + m.deleted, 0),
    },
    errors: findings.filter((f) => f.severity === "error").length,
    warnings: findings.filter((f) => f.severity === "warn").length,
    findings,
  };
  const packs = Object.entries(data.platforms).map(([id, version]) => `${id} ${version}`);
  const text = [
    "kit support report",
    `kit: ${data.kit.name || "unknown"} ${data.kit.version || "unknown"} (commit ${data.kit.commit.slice(0, 12) || "unknown"})`,
    `os: ${data.os.platform} ${data.os.release} ${data.os.arch}`,
    `bun: ${data.bun}`,
    `repo kind: ${data.kind}`,
    `platform packs: ${packs.join(", ") || "none"}`,
    `modules: ${data.modules.installed.join(", ") || "none"} (customized files: ${data.modules.customizedFiles}, deleted: ${data.modules.deletedFiles})`,
    `findings: ${data.errors} errors, ${data.warnings} warnings`,
    ...findings
      .filter((f) => f.severity !== "info")
      .map((f) => `  ${f.severity === "error" ? "ERROR" : "warn "} ${f.id}${f.path ? ` ${f.path}` : ""}: ${f.message}`),
  ].join("\n");
  return ok({ support: data, text }, text);
}
