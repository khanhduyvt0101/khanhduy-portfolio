import { existsSync } from "node:fs";
import { join } from "node:path";
import type { KitConfig } from "../../../config/src/index.ts";
import { readText, tryReadJson } from "../fsx.ts";
import type { Manifest } from "../manifest.ts";
import { findFixedSecurityTxt, fixedSecurityTxtMessage, readSmallText } from "../security-txt-lint.ts";
import { type Deviation, repoDeviations } from "./adopt-checks.ts";
import type { Finding } from "./doctor.ts";
import { parseJsonc } from "./doctor-checks.ts";

/** Packs that run as a process or Worker: they get a smoke step (engineering.md 3.4). */
const RUNNABLE = new Set(["web", "service", "discord", "mcp", "ios", "android", "mac"]);
/** Packs whose presence makes a product handle accounts or user data (app-security.md "Tiers"). */
const USER_DATA = new Set(["web", "service", "discord", "mcp", "ios", "android", "mac"]);
/** Native clients shipped to users: their server keeps compat cases (engineering.md 3.6). */
const SHIPPED_CLIENTS = new Set(["ios", "android", "mac"]);
const BIOME_KEYS = new Set(["$schema", "extends", "files", "root", "vcs"]);
/**
 * engineering.md 7.1: the closed `docs/` list (plus files a kit standard names for a job). Anything else is know-how
 * that belongs in a skill, the code or the change request.
 */
const DOCS_ALLOWED = new Set([
  "features.md",
  "claims.md",
  "support.md",
  "lessons.md",
  "architecture.md",
  "data.md",
  "market.md",
  "growth.md",
  "growth-decisions.md",
  "support-noise.md",
  "capabilities.md",
  "team-ids.md",
  "plan.md",
  "signing-keys.md",
]);
const DOCS_DIRS = ["incidents/", "seo/"];
const COOLDOWN_S = 259200;

const warn = (findings: Finding[], id: string, message: string, path?: string) =>
  findings.push({ id, severity: "warn", message, ...(path ? { path } : {}) });

/** Package directories of the installed packs (manifest paths). */
function packageDirs(manifest: Manifest): { pack: string; dir: string }[] {
  return Object.entries(manifest.platforms).flatMap(([pack, p]) =>
    [...new Set(Object.values(p.paths))].map((dir) => ({ pack, dir })),
  );
}

/** app-security.md: tier floor, data map, cooldown, trusted list, security.txt Expires, compose hardening. */
export function checkSecurity(
  root: string,
  manifest: Manifest,
  config: KitConfig,
  files: string[],
  findings: Finding[],
) {
  if (manifest.kind === "platform") return;
  const dataMap = readText(join(root, "docs", "data.md"));
  const packs = Object.keys(manifest.platforms);
  let floor = packs.some((p) => USER_DATA.has(p)) ? 1 : 0;
  if (dataMap && /\|\s*`?sensitive`?\s*\|/i.test(dataMap)) floor = 2;
  const declared = config.security?.tier;
  if ((declared ?? 1) < floor)
    findings.push({
      id: "security-tier-too-low",
      severity: "error",
      path: "kit.config.ts",
      message: `security.tier ${declared ?? 1} is below the floor ${floor} (${floor === 2 ? "a sensitive row in docs/data.md" : `packs ${packs.join(", ")}`}); app-security.md "Tiers"`,
    });
  if (floor >= 1 && dataMap === null)
    findings.push({
      id: "data-map-missing",
      // required at T1 (app-security.md "Tier deltas"); a warning until the product declares its tier
      severity: declared === undefined ? "warn" : "error",
      path: "docs/data.md",
      message: "no data map: one row per store with class, retention and deletion path (skill kit-security, data.md)",
    });
  if (existsSync(join(root, "package.json"))) {
    const bunfig = readText(join(root, "bunfig.toml")) ?? "";
    const age = Number(/^\s*minimumReleaseAge\s*=\s*(\d+)/m.exec(bunfig)?.[1] ?? 0);
    if (age < COOLDOWN_S)
      warn(
        findings,
        "bunfig-cooldown-missing",
        `[install] minimumReleaseAge = ${COOLDOWN_S} (3 days) is not set`,
        "bunfig.toml",
      );
    const pkg = tryReadJson<{ trustedDependencies?: unknown }>(join(root, "package.json"));
    if (pkg && !Array.isArray(pkg.trustedDependencies))
      warn(
        findings,
        "trusted-deps-implicit",
        "no explicit trustedDependencies list (an empty list where possible)",
        "package.json",
      );
  }
  const sectxt = findFixedSecurityTxt(files, (f) => readSmallText(join(root, f)));
  if (sectxt.length)
    findings.push({
      id: "security-txt-fixed-expires",
      severity: "error",
      path: sectxt[0]?.path ?? "",
      message: fixedSecurityTxtMessage(sectxt) ?? "",
    });
  for (const file of files.filter((f) => /(^|\/)(docker-)?compose[^/]*\.ya?ml$/.test(f))) {
    const text = readText(join(root, file)) ?? "";
    const gaps = [
      /cap_drop:\s*(\[\s*ALL\s*\]|\n\s*-\s*ALL)/.test(text) ? "" : "no cap_drop ALL",
      /no-new-privileges/.test(text) ? "" : "no no-new-privileges",
      /privileged:\s*true/.test(text) ? "privileged" : "",
      /network_mode:\s*["']?host/.test(text) ? "host network" : "",
      /docker\.sock/.test(text) ? "docker socket" : "",
      /^\s*image:\s*(?!\$\{)[^\s@]+\s*$/m.test(text) ? "image without @sha256 digest" : "",
    ].filter(Boolean);
    if (gaps.length) warn(findings, "compose-unhardened", `${gaps.join(", ")} (app-security.md row 37)`, file);
  }
}

/** engineering.md: the five findings (essential flows, smoke, compat, catalog drift, local Biome rules) + coverage. */
export function checkEngineering(
  root: string,
  manifest: Manifest,
  files: string[],
  stepIds: string[] | null,
  findings: Finding[],
) {
  const dirs = packageDirs(manifest);
  for (const { dir } of dirs) {
    const agents = readText(join(root, dir, "AGENTS.md"));
    if (!existsSync(join(root, dir))) continue;
    if (agents === null || !/essential flows/i.test(agents))
      warn(
        findings,
        "essential-flows-missing",
        "package AGENTS.md has no `Essential flows` line (`none yet` is valid)",
        `${dir}/AGENTS.md`,
      );
  }
  if (stepIds) {
    const flows = (dir: string) => {
      const m = /essential flows[^\n]*:\s*([^\n]*)/i.exec(readText(join(root, dir, "AGENTS.md")) ?? "");
      return !!m && !/none yet/i.test(m[1] ?? "");
    };
    for (const pack of new Set(dirs.filter((d) => RUNNABLE.has(d.pack) && flows(d.dir)).map((d) => d.pack)))
      if (!stepIds.some((id) => id.startsWith(`${pack}:`) && /smoke/.test(id)))
        warn(
          findings,
          "smoke-missing",
          `pack ${pack} declares essential flows but gate full has no ${pack}:*smoke* step`,
        );
  }
  if (Object.keys(manifest.platforms).some((p) => SHIPPED_CLIENTS.has(p))) {
    // the replay layout (compat/clients/<client>@<version>/*.json) or the older one-file form
    const cases = files.filter((f) => /(^|\/)compat\/([^/]+@[^/]+\.jsonl|clients\/[^/]+@[^/]+\/[^/]+\.json)$/.test(f));
    if (!cases.length)
      warn(
        findings,
        "compat-missing",
        "shipped native clients but no recorded compat cases (compat/clients/<client>@<version>/*.json)",
      );
  }
  const specs = new Map<string, Set<string>>();
  const catalog = tryReadJson<{ catalog?: Record<string, string> }>(join(root, "package.json"))?.catalog ?? {};
  for (const file of ["package.json", ...files.filter((f) => /^packages\/[^/]+\/package\.json$/.test(f))]) {
    const pkg = tryReadJson<Record<string, Record<string, string> | undefined>>(join(root, file));
    for (const name of ["@biomejs/biome", "typescript", "wrangler"]) {
      const raw = pkg?.devDependencies?.[name] ?? pkg?.dependencies?.[name];
      const v = raw === "catalog:" ? (catalog[name] ?? raw) : raw;
      if (v) specs.set(name, new Set([...(specs.get(name) ?? []), v]));
    }
  }
  for (const [name, set] of specs)
    if (set.size > 1)
      warn(findings, "catalog-drift", `${name} is declared as ${[...set].join(", ")}: one version in the Bun catalog`);
  for (const file of files.filter((f) => /(^|\/)biome\.jsonc?$/.test(f) && !f.startsWith("kit/"))) {
    const raw = parseJsonc(readText(join(root, file)) ?? "") as Record<string, unknown> | null;
    if (!raw) continue;
    const extra = Object.keys(raw).filter((k) => !BIOME_KEYS.has(k));
    // a nested config (`root: false`) extends the repo root with "//", which extends the kit base
    const base =
      JSON.stringify(raw.extends ?? "").includes("biome.base.json") || (raw.root === false && raw.extends === "//");
    if (extra.length || !base)
      warn(
        findings,
        "biome-local-rules",
        `${base ? "" : "does not extend the kit base; "}${extra.length ? `local keys: ${extra.join(", ")}` : ""}`.replace(
          /; $/,
          "",
        ),
        file,
      );
  }
  if (manifest.kind !== "platform") {
    const extra = files.filter(
      (f) => f.startsWith("docs/") && !DOCS_ALLOWED.has(f.slice(5)) && !DOCS_DIRS.some((d) => f.slice(5).startsWith(d)),
    );
    if (extra.length)
      warn(
        findings,
        "docs-extra",
        `${extra.length} file(s) outside the closed docs/ list (engineering.md 7.1): ${extra.slice(0, 8).join(", ")}${extra.length > 8 ? ", ..." : ""}; move know-how to a skill (.agents/skills/<product>-<topic>/) or the code`,
        "docs",
      );
  }
  const deviations: Deviation[] = [];
  repoDeviations(root, files, deviations);
  for (const d of deviations.filter((x) => x.kind === "coverage-thresholds"))
    warn(findings, "coverage-thresholds", d.detail, d.path || undefined);
}
