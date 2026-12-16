// Runs fed by outsiders' text (standard `security.md`: every kind whose inputs are untrusted in `trust/table.ts`, e.g.
// bugfix, feature, support, insights, keywords, growth, blog): their changes may merge on their own only when they
// stay out of the places an injected instruction would aim at. A change that touches CI, git hooks, deploy/ops
// scripts, secrets/env files, dependency manifests, agent instructions or auth/payment code is left on its PR
// (`result.json` action), never merged by the run. A precheck that flags input (`KIT_UNTRUSTED_FLAGGED:` line) makes
// the run hostile: it merges nothing.

import { channelTrust, inputsOf } from "./trust/table.ts";
import { JOB_KINDS, type JobKind } from "./types.ts";

/** A job reads outsiders' text: its inputs are below `internal` (follow-ups are judged per run by their lineage). */
export function readsUntrusted(job: { kind: JobKind; inputs?: readonly string[] | null }): boolean {
  const inputs = inputsOf(job);
  if (inputs.includes("asks")) return false;
  const t = channelTrust(inputs);
  return t === "untrusted" || t === "hostile";
}

/** Job kinds whose default input is outsiders' text. */
export const UNTRUSTED_KINDS: ReadonlySet<string> = new Set(JOB_KINDS.filter((kind) => readsUntrusted({ kind })));

/** File endings of program code (scopes the name-based auth/payment globs: `authors.yml` or a blog post is not code). */
const CODE = "{ts,tsx,js,jsx,mjs,cjs,mts,cts,py,go,rs,swift,kt,kts,java,rb,php,cs,dart,vue,svelte,astro,ex,exs}";

/**
 * Protected paths whose changes are HELD on the PR, never dropped (`trust/trim.ts`, security.md rule 18): what
 * changes meaning at runtime while the rest still passes the gate (deploy/runtime config, environment files) and app
 * code where an injected change does the most harm (auth, payment, permissions, data schema), where dropping would
 * drop the fix itself. The changes of every other protected path are dropped from an untrusted run's branch.
 */
export const HELD_CONFIG_PATHS: readonly string[] = [
  "**/wrangler.toml",
  "**/wrangler.json",
  "**/wrangler.jsonc",
  "**/Dockerfile*",
  "**/docker-compose*.y*ml",
  "**/compose*.y*ml",
  "**/_headers",
  "**/_redirects",
  "**/.well-known/**",
  "**/.env*",
];

/** Sensitive app code (held); test files never match these name-based globs (a test cannot ship an auth change). */
export const SENSITIVE_CODE_PATHS: readonly string[] = [
  "**/auth/**",
  `**/*auth*.${CODE}`,
  `**/*login*.${CODE}`,
  `**/*session*.${CODE}`,
  `**/*permission*.${CODE}`,
  `**/*middleware*.${CODE}`,
  "**/payment*/**",
  `**/*payment*.${CODE}`,
  "**/billing/**",
  `**/*billing*.${CODE}`,
  "**/stripe/**",
  `**/*stripe*.${CODE}`,
  "**/checkout/**",
  `**/*checkout*.${CODE}`,
  `**/*subscription*.${CODE}`,
  `**/*webhook*.${CODE}`,
  "**/migrations/**",
  "**/*.sql",
];

/**
 * Paths a run fed by outsiders may change only through its PR (globs, repo-relative, matched case-insensitively).
 * They cover what runs at install, build, test, hook, CI or deploy time without being app code, plus agent
 * instructions, secrets, dependencies and auth/payment code. App code and its tests are NOT listed: they run at the
 * gate and the release like the rest of the app, so no glob list can keep a merged change from running later; the
 * second check (rule 4) reads every change instead.
 */
export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  // CI and forge configuration
  ".github/**",
  ".forgejo/**",
  ".gitea/**",
  ".gitlab-ci.yml",
  ".circleci/**",
  "**/Jenkinsfile",
  "renovate.json",
  // agent hosts' own settings and hooks (a merged hook runs in every later session)
  "**/.claude/**",
  "**/.codex/**",
  "**/.cursor/**",
  "**/.vscode/**",
  "**/.devcontainer/**",
  // the runner's own folder (it writes there as root) and the kit
  ".autopilot",
  ".autopilot/**",
  "kit.config.*",
  "kit/**",
  ".kit/**",
  // what runs code at install, build, test, lint or diff time
  ".gitattributes",
  "**/.gitattributes",
  ".gitmodules",
  "**/.npmrc",
  "**/.yarnrc*",
  "**/.pnpmfile.*",
  "**/pnpm-workspace.yaml",
  "**/bunfig.toml",
  "**/Makefile",
  "**/GNUmakefile",
  "**/*.mk",
  "**/Justfile",
  "**/Taskfile*",
  "**/Rakefile",
  "**/Procfile",
  "**/mise.toml",
  "**/.tool-versions",
  "**/.envrc",
  "**/*.config.*",
  "**/.babelrc*",
  "**/.eslintrc*",
  "**/.prettierrc*",
  "**/.storybook/**",
  "**/patches/**",
  "**/build.rs",
  "**/setup.py",
  "**/setup.cfg",
  "**/tox.ini",
  "**/noxfile.py",
  "**/conftest.py",
  "**/*setup-tests*",
  "**/*setupTests*",
  "**/*test-setup*",
  "**/*global-setup*",
  "**/*global-teardown*",
  "**/vitest.setup.*",
  "**/jest.setup.*",
  "**/test/preload*",
  "**/*.sh",
  "**/*.bash",
  "**/*.ps1",
  "scripts/**",
  "**/bin/**",
  // git hooks and the gate
  "**/lefthook*.yml",
  "**/.husky/**",
  "**/.githooks/**",
  "**/.pre-commit-config.yaml",
  // the security gate's own allowlists (a change must not allow its own secret or vulnerable package)
  "**/.gitleaks.toml",
  "**/.gitleaksignore",
  "**/osv-scanner.toml",
  // deploy, release and operations
  "ops/**",
  "deploy/**",
  "infra/**",
  "**/fastlane/**",
  "**/fly.toml",
  "**/vercel.json",
  "**/netlify.toml",
  "**/*.service",
  "**/*.timer",
  "**/*.tf",
  "**/Caddyfile",
  // native build files (Xcode, Gradle, CocoaPods, SwiftPM)
  "**/*.pbxproj",
  "**/*.xcscheme",
  "**/*.xcconfig",
  "**/Package.swift",
  "**/Package.resolved",
  "**/*.podspec",
  "**/*.gradle*",
  "**/gradle/**",
  "**/gradlew*",
  "**/gradle.properties",
  // secrets and environment
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  `**/*secret*.${CODE}`,
  "**/*secret*.{json,yaml,yml,toml,ini,env,conf,cfg,txt,properties,plist,xml}",
  "**/*secrets*/**",
  "**/*credential*",
  // dependencies (an added package is code from outside)
  "**/package.json",
  "**/bun.lock",
  "**/bun.lockb",
  "**/package-lock.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/requirements*.txt",
  "**/pyproject.toml",
  "**/uv.lock",
  "**/poetry.lock",
  "**/go.mod",
  "**/go.sum",
  "**/Cargo.toml",
  "**/Cargo.lock",
  "**/Gemfile*",
  "**/Podfile*",
  "**/pubspec.yaml",
  "**/pubspec.lock",
  "**/composer.json",
  "**/composer.lock",
  "**/Pipfile*",
  "**/*.gemspec",
  "**/*.csproj",
  // agent instructions (an injected rule would steer every later run)
  "**/AGENTS*.md",
  "**/CLAUDE.md",
  "**/CLAUDE.local.md",
  "**/.agents/**",
  "autopilot/**",
  "docs/standards/**",
  ...HELD_CONFIG_PATHS,
  ...SENSITIVE_CODE_PATHS,
];

/** The protected paths of a job: its own list (`protectedPaths`, [] = none), else the default for untrusted inputs. */
export function protectedPathsOf(job: {
  kind: JobKind;
  protectedPaths?: string[];
  inputs?: readonly string[] | null;
}): readonly string[] {
  if (job.protectedPaths) return job.protectedPaths;
  return readsUntrusted(job) ? DEFAULT_PROTECTED_PATHS : [];
}

/**
 * A test file by its NAME (`x.test.ts`, `x.spec.js`, `x_test.go`, `test_x.py`, `FooTests.swift`, `FooTest.kt`), never
 * by its folder alone: a file-based router serves `pages/test/login.ts` as a page.
 */
export const isTestFile = (f: string): boolean =>
  /\.(test|spec)\.[a-z0-9]+$/i.test(f) ||
  /_test\.(go|py|rb|exs?)$/.test(f) ||
  /(^|\/)test_[^/]+\.py$/.test(f) ||
  /[a-z0-9]Tests?\.(swift|kt|kts|java|cs)$/.test(f);

/** The name-based sensitive-code globs (`*auth*.<code>` ...): a test file never matches them. */
const BY_NAME = new Set(SENSITIVE_CODE_PATHS.filter((g) => g.endsWith(`.${CODE}`)).map((g) => g.toLowerCase()));

/** Changed files that match a protected glob (case-insensitive; a test file never matches a name-based code glob). */
export function protectedHits(files: string[], globs: readonly string[]): string[] {
  // both sides lower-case: `GNUmakefile`, `makefile` or `Agents.md` must not slip past a glob written another way
  const gs = globs.map((g) => {
    const low = g.toLowerCase();
    return { glob: new Bun.Glob(low), code: BY_NAME.has(low) };
  });
  return files.filter((f) => {
    const low = f.toLowerCase();
    return gs.some((g) => g.glob.match(low) && !(g.code && isTestFile(f)));
  });
}

/**
 * The precheck's lines `KIT_UNTRUSTED_FLAGGED: <id> [<id> ...] [(labels)]`: input ids the guard flagged. Every such line
 * counts; a line whose ids cannot be read still flags the run (`unnamed`): the decision layer fails closed.
 */
export function flaggedInput(stdout: string): string[] {
  const ids: string[] = [];
  let seen = false;
  for (const m of stdout.matchAll(/^KIT_UNTRUSTED_FLAGGED:[ \t]*(.*)$/gm)) {
    seen = true;
    for (const x of (m[1] ?? "").replace(/\([^)]*\)/g, " ").split(/[\s,]+/))
      if (/^[A-Za-z0-9_-]{1,80}$/.test(x)) ids.push(x);
  }
  if (seen && !ids.length) ids.push("unnamed");
  return [...new Set(ids)].slice(0, 50);
}

/** Why this run's change must wait for the lead's review instead of merging, or null when it may merge. */
export function reviewReason(
  files: string[],
  job: { kind: JobKind; protectedPaths?: string[]; inputs?: readonly string[] | null },
  flagged: string[],
) {
  const hits = protectedHits(files, protectedPathsOf(job));
  const why: string[] = [];
  if (flagged.length) why.push(`the guard flagged report(s) ${flagged.slice(0, 5).join(", ")} as a possible injection`);
  if (hits.length)
    why.push(
      `it changes protected paths (${hits.slice(0, 6).join(", ")}${hits.length > 6 ? `, +${hits.length - 6}` : ""})`,
    );
  return why.length ? why.join("; ") : null;
}
