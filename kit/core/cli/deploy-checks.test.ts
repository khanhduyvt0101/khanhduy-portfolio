import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { dropGitHookEnv } from "../gates/src/git-env.ts";

const kitRoot = resolve(import.meta.dir, "..", "..");
const main = join(import.meta.dir, "src", "main.ts");
const tmp = mkdtempSync(join(tmpdir(), "kit-deploy-checks-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function kit(cwd: string, ...args: string[]) {
  const env = { ...process.env };
  dropGitHookEnv(env);
  const run = Bun.spawnSync(["bun", main, ...args, "--json"], { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, ...(JSON.parse(run.stdout.toString()) as { data: Record<string, any> }) };
}
const write = (root: string, file: string, text: string) => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
};

test("adopted web product: own 100% deploy and a health body without version are warnings; doctor flags the deploy", () => {
  const repo = join(tmp, "legacy");
  write(repo, "package.json", JSON.stringify({ name: "legacy", workspaces: ["packages/*"] }));
  write(repo, "packages/server/wrangler.jsonc", '{ "name": "legacy-api", "main": "src/index.ts" }');
  write(
    repo,
    "packages/server/package.json",
    JSON.stringify({ scripts: { "deploy:prod": "bun scripts/deploy-prod.ts" } }),
  );
  write(repo, "packages/server/scripts/deploy-prod.ts", 'run(["bunx", "wrangler", "deploy", "-c", config]);\n');
  write(repo, "packages/server/src/healthz.ts", 'app.get("/healthz", (c) => c.json({ ok: true, cards: 1 }));\n');
  const adopted = kit(repo, "adopt", "--kit", kitRoot);
  expect(adopted.code).toBe(0);
  const warnings = (adopted.data.deviations as { kind: string; path?: string; severity?: string }[]).filter(
    (d) => d.severity === "warn",
  );
  expect(warnings.map((d) => `${d.kind}:${d.path}`)).toEqual([
    "deploy-not-gradual:packages/server/scripts/deploy-prod.ts",
    "health-no-version:packages/server/src/healthz.ts",
  ]);
  const ids = (out: { data: Record<string, any> }) =>
    (out.data.findings as { id: string; severity: string }[]).filter((f) => f.id === "deploy-not-gradual");
  expect(ids(kit(repo, "doctor")).map((f) => f.severity)).toEqual(["warn"]);
  // doctor runs the same health check as adopt.
  const health = (kit(repo, "doctor").data.findings as { id: string; path?: string; severity: string }[]).filter(
    (f) => f.id === "health-no-version",
  );
  expect(health.map((f) => `${f.severity}:${f.path}`)).toEqual(["warn:packages/server/src/healthz.ts"]);
  // Through the rollout module the same script is gradual: the warning goes away.
  write(
    repo,
    "packages/server/scripts/deploy-prod.ts",
    'import { rollout } from "@kit/rollout";\n// wrangler deploy\n',
  );
  expect(ids(kit(repo, "doctor"))).toEqual([]);
});

test("deploy-not-gradual: a deploy script whose local helper calls wrangler deploy warns; a rollout reference clears it", () => {
  const repo = join(tmp, "helper");
  const pkg = "packages/server";
  write(repo, "package.json", JSON.stringify({ name: "helper", workspaces: ["packages/*"] }));
  write(repo, `${pkg}/wrangler.jsonc`, '{ "name": "helper-api", "main": "src/index.ts" }');
  write(repo, `${pkg}/package.json`, JSON.stringify({ scripts: { "deploy:prod": "bun scripts/deploy-prod.ts" } }));
  write(
    repo,
    `${pkg}/scripts/deploy-prod.ts`,
    'import { deployWorker } from "./lib/deploy-worker";\ndeployWorker("api");\n',
  );
  write(
    repo,
    `${pkg}/scripts/lib/deploy-worker.ts`,
    'import { run } from "./run.js";\nexport const deployWorker = (c: string) => run(["bunx", "wrangler", "deploy", "-c", c]);\n',
  );
  write(repo, `${pkg}/scripts/lib/run.ts`, "export const run = (args: string[]) => Bun.spawnSync(args);\n");
  const paths = () =>
    (kit(repo, "adopt", "--dry-run", "--kit", kitRoot).data.deviations as { kind: string; path?: string }[])
      .filter((d) => d.kind === "deploy-not-gradual")
      .map((d) => d.path);
  // The helper also holds a config writer: scripts that import only the writer (or whose own wrangler call is a
  // dry run) are not deploy paths, though they mention production.
  const lib = readFileSync(join(repo, `${pkg}/scripts/lib/deploy-worker.ts`), "utf8");
  write(
    repo,
    `${pkg}/scripts/lib/deploy-worker.ts`,
    `${lib}export function writeConfig() {\n  return "production";\n}\n`,
  );
  const writer = 'import { writeConfig } from "./lib/deploy-worker";\nwriteConfig(); // production\n';
  write(repo, `${pkg}/scripts/deploy-config.ts`, writer);
  const plan =
    'import { deployWorker } from "./lib/deploy-worker";\n// production plan\nBun.spawnSync(["wrangler", "deploy", "--dry-run"]);\n';
  write(repo, `${pkg}/scripts/deploy-plan.ts`, plan);
  expect(paths()).toEqual([`${pkg}/scripts/deploy-prod.ts`]);
  // A helper two levels down goes through the rollout module: gradual, no warning.
  write(
    repo,
    `${pkg}/scripts/lib/run.ts`,
    'import { rollout } from "../../../../kit/core/rollout/src/index.ts";\nexport const run = (args: string[]) => rollout;\n',
  );
  expect(paths()).toEqual([]);
});

test("deploy-not-gradual names the package.json of an inline deploy; a Swift package is reported as one", () => {
  const repo = join(tmp, "inline");
  write(repo, "package.json", JSON.stringify({ name: "inline", workspaces: ["packages/*"] }));
  write(repo, "packages/website/wrangler.jsonc", '{ "name": "inline-web", "main": "workers/app.ts" }');
  // The deploy is inline; the same line also runs a helper script that does not deploy.
  const deploy =
    "react-router build && wrangler deploy -c build/server/wrangler.json && ../../scripts/set-commits.sh web";
  write(repo, "packages/website/package.json", JSON.stringify({ scripts: { "deploy:production": deploy } }));
  write(repo, "scripts/set-commits.sh", 'curl -X POST "$WATCH_URL/commits"\n');
  // A SwiftPM package (no Xcode app project) beside the web packages.
  write(repo, "packages/mcp/package.json", JSON.stringify({ name: "@inline/mcp", private: true }));
  write(repo, "packages/mcp/Package.swift", "// swift-tools-version: 6.0\nimport PackageDescription\n");
  const out = kit(repo, "adopt", "--dry-run", "--kit", kitRoot).data;
  const deviations = out.deviations as { kind: string; path?: string; detail: string }[];
  const gradual = deviations.filter((d) => d.kind === "deploy-not-gradual");
  expect(gradual.map((d) => d.path)).toEqual(["packages/website/package.json"]);
  expect(gradual[0]?.detail).toContain("`deploy:production` in packages/website/package.json");
  expect(out.swiftPackages).toEqual(["packages/mcp"]);
  const swift = deviations.filter((d) => d.kind === "swift-package");
  expect(swift.map((d) => d.path)).toEqual(["packages/mcp"]);
  expect(swift[0]?.detail).toContain("swift test");
  // Reported once, as a Swift package, not again as an uncovered workspace package.
  expect(deviations.filter((d) => d.kind === "no-pack" && d.detail.includes("packages/mcp"))).toEqual([]);
});

test("gates.steps.<pack step>: after and (without run) inputs are merged into the pack step's own; host replaces", () => {
  const repo = join(tmp, "legacy");
  write(
    repo,
    "kit.config.ts",
    'export default { gates: { steps: { "web:deploy:plan": { after: ["web:website:bundle", "web:server:build"] }, "web:nope": { after: ["x"] }, "web:server:typecheck": { after: ["web:server:build", "typo"] }, "web:server:build": { inputs: ["packages/content/**"], host: ["signing"] } } } };\n',
  );
  const plan = kit(repo, "gate", "deploy", "--plan");
  expect(plan.code).toBe(0);
  const after = (p: typeof plan, id: string) =>
    (p.data.steps as { id: string; after?: string[] }[]).find((s) => s.id === id)?.after;
  expect(after(plan, "web:deploy:plan")).toEqual(["web:server:build", "web:website:build", "web:website:bundle"]);
  expect(plan.data.unknownOverrides).toEqual(["web:nope"]);
  const build = (plan.data.steps as { id: string; inputs: string[]; host?: string[] }[]).find(
    (s) => s.id === "web:server:build",
  );
  expect(build?.inputs.length).toBeGreaterThan(1); // the pack's own inputs stay
  expect([build?.inputs.at(-1), build?.host]).toEqual(["packages/content/**", ["signing"]]);
  // Ordering only: in the fast gate (no build step) the build id is dropped; an id of no gate stays and fails there.
  expect(after(kit(repo, "gate", "fast", "--plan"), "web:server:typecheck")).toEqual(["typo"]);
});

test("health-no-version: only real handlers count, not files that merely mention /healthz", () => {
  const repo = join(tmp, "health-mentions");
  write(repo, "package.json", JSON.stringify({ name: "mentions", workspaces: ["packages/*"] }));
  write(repo, "packages/server/wrangler.jsonc", '{ "name": "mentions-api", "main": "lib/index.ts" }');
  // The real handler answers with a version: fine.
  write(
    repo,
    "packages/server/lib/healthz.ts",
    "export const healthz = () => Response.json({ ok: true, version: id });\n",
  );
  // A router that hands the path to that module, a route-template list, an e2e spec calling it: not handlers.
  write(
    repo,
    "packages/server/lib/create-app.ts",
    'import { healthz } from "./healthz";\napp.get("/healthz", () => healthz());\napp.get("/x", (c) => c.json({}));\n',
  );
  write(repo, "packages/server/lib/trace-route.ts", 'export const templates = ["/", "/healthz", "/rpc/:p"];\n');
  write(repo, "e2e/app.spec.ts", 'expect((await request.get("/healthz")).ok()).toBe(true);\n');
  // Health schemas and UI components do not answer rollout health requests.
  write(repo, "packages/util/lib/contract/health.ts", "export const health = z.object({ ok: z.boolean() });\n");
  write(repo, "packages/web/lib/provider-health-card.tsx", "export const ProviderHealthCard = () => <p>OK</p>;\n");
  write(
    repo,
    "packages/server/lib/create-health-response.ts",
    "export const createHealthResponse = () => Response.json({ ok: true });\n",
  );
  write(repo, "packages/web/routes/healthz.ts", "export const loader = () => ({ ok: true });\n");
  // An inline handler without a version still warns.
  write(repo, "packages/web/lib/handle.ts", 'if (path === "/healthz") return Response.json({ ok: true });\n');
  const deviations = kit(repo, "adopt", "--dry-run", "--kit", kitRoot).data.deviations as {
    kind: string;
    path?: string;
  }[];
  expect(deviations.filter((d) => d.kind === "health-no-version").map((d) => d.path)).toEqual([
    "packages/server/lib/create-health-response.ts",
    "packages/web/lib/handle.ts",
    "packages/web/routes/healthz.ts",
  ]);
});

test("deploy-not-gradual: a Discord bot deploy that restarts the process warns; the pack's release clears it", () => {
  const repo = join(tmp, "bot");
  const pkg = "packages/bot";
  write(repo, "package.json", JSON.stringify({ name: "bot", workspaces: ["packages/*"] }));
  write(
    repo,
    `${pkg}/package.json`,
    JSON.stringify({
      dependencies: { "discord.js": "14.27.0" },
      scripts: { "deploy:prod": "bash scripts/release.sh prod" },
    }),
  );
  write(repo, `${pkg}/src/commands/ping.ts`, "export const ping = 1;\n");
  write(repo, `${pkg}/scripts/register-commands.ts`, "export {};\n");
  write(repo, `${pkg}/scripts/release.sh`, "systemctl restart bot@prod\n");
  const found = () =>
    (kit(repo, "adopt", "--dry-run", "--kit", kitRoot).data.deviations as { kind: string; detail: string }[]).filter(
      (d) => d.kind === "deploy-not-gradual",
    );
  expect(found().map((d) => d.detail)).toEqual([expect.stringContaining("restarts the Discord bot")]);
  write(repo, `${pkg}/scripts/release.sh`, "bun scripts/deploy.ts production --yes # uses @kit/rollout\n");
  expect(found()).toEqual([]);
});
