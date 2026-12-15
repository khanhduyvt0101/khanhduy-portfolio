// Runs fed by outsiders' text (the `support` intake reads user reports and support mail): their changes may merge on
// their own only when they stay out of the places an injected instruction would aim at. A change that touches CI,
// git hooks, deploy/ops scripts, secrets/env files, dependency manifests, agent instructions or auth/payment code is
// left on its PR for the lead's review (`result.json` action), never merged by the run. The support precheck screens
// the waiting reports first (`KIT_UNTRUSTED_FLAGGED:` line): a run that saw a flagged report merges nothing.

/** Job kinds whose input is outsiders' text. */
export const UNTRUSTED_KINDS: ReadonlySet<string> = new Set(["support"]);

/** Paths a run fed by outsiders may change only through a reviewed PR (globs, repo-relative). */
export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  // CI and forge configuration
  ".github/**",
  ".forgejo/**",
  ".gitea/**",
  ".gitlab-ci.yml",
  ".circleci/**",
  "**/Jenkinsfile",
  // git hooks and the gate
  "lefthook*.yml",
  ".husky/**",
  ".githooks/**",
  ".pre-commit-config.yaml",
  "kit.config.ts",
  "kit/**",
  ".kit/**",
  // deploy, release and operations
  "ops/**",
  "deploy/**",
  "infra/**",
  "scripts/**deploy*",
  "scripts/**release*",
  "**/wrangler.toml",
  "**/wrangler.json",
  "**/wrangler.jsonc",
  "**/Dockerfile*",
  "**/docker-compose*.y*ml",
  "**/compose*.y*ml",
  "**/fly.toml",
  "**/vercel.json",
  "**/netlify.toml",
  "**/*.service",
  "**/*.timer",
  // secrets and environment
  "**/.env*",
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  "**/*secret*",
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
  "**/build.gradle*",
  "**/*.csproj",
  // agent instructions (an injected rule would steer every later run)
  "AGENTS.md",
  "**/AGENTS.md",
  "CLAUDE.md",
  "**/CLAUDE.md",
  ".agents/**",
  "autopilot/**",
  "docs/standards/**",
  // auth, payment, permissions, data schema
  "**/auth/**",
  "**/*auth*.*",
  "**/*login*.*",
  "**/*session*.*",
  "**/*permission*.*",
  "**/*middleware*.*",
  "**/payment*/**",
  "**/*payment*.*",
  "**/billing/**",
  "**/*billing*.*",
  "**/stripe/**",
  "**/*stripe*.*",
  "**/checkout/**",
  "**/*checkout*.*",
  "**/*subscription*.*",
  "**/*webhook*.*",
  "**/migrations/**",
  "**/*.sql",
];

/** The protected paths of a job: its own list (`protectedPaths`, [] = none), else the default for untrusted kinds. */
export function protectedPathsOf(job: { kind: string; protectedPaths?: string[] }): readonly string[] {
  if (job.protectedPaths) return job.protectedPaths;
  return UNTRUSTED_KINDS.has(job.kind) ? DEFAULT_PROTECTED_PATHS : [];
}

/** Changed files that match a protected glob (case-insensitive on the file name part). */
export function protectedHits(files: string[], globs: readonly string[]): string[] {
  const gs = globs.map((g) => new Bun.Glob(g));
  return files.filter((f) => gs.some((g) => g.match(f) || g.match(f.toLowerCase())));
}

/** The support precheck's line `KIT_UNTRUSTED_FLAGGED: <id> [<id> ...] [(labels)]`: report ids the guard flagged. */
export function flaggedInput(stdout: string): string[] {
  const m = /^KIT_UNTRUSTED_FLAGGED:[ \t]*(.*)$/m.exec(stdout);
  if (!m) return [];
  return (m[1] ?? "")
    .replace(/\(.*\)/, "")
    .split(/[\s,]+/)
    .filter((x) => /^[A-Za-z0-9_-]{4,80}$/.test(x))
    .slice(0, 50);
}

/** Why this run's change must wait for the lead's review instead of merging, or null when it may merge. */
export function reviewReason(files: string[], job: { kind: string; protectedPaths?: string[] }, flagged: string[]) {
  const hits = protectedHits(files, protectedPathsOf(job));
  const why: string[] = [];
  if (flagged.length) why.push(`the guard flagged report(s) ${flagged.slice(0, 5).join(", ")} as a possible injection`);
  if (hits.length)
    why.push(
      `it changes protected paths (${hits.slice(0, 6).join(", ")}${hits.length > 6 ? `, +${hits.length - 6}` : ""})`,
    );
  return why.length ? why.join("; ") : null;
}
