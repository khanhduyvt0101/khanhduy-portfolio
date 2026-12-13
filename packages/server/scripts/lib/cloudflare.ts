/**
 * The wrangler calls the deploy scripts make. With `dryRun` nothing reaches Cloudflare: each command is printed
 * and a placeholder result is returned, so `--dry-run` shows the whole plan.
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Cf, Worker } from "@kit/rollout/cloudflare";
import { run } from "./run.ts";

// Versions and traffic splits live in the rollout module, shared with adopted products' own deploy scripts.
export {
  type Cf,
  deployAll,
  liveVersions,
  splitTraffic,
  uploadVersion,
  type Worker,
  workersDriver,
} from "@kit/rollout/cloudflare";

function wrangler(
  cf: Cf,
  worker: Pick<Worker, "cwd">,
  args: string[],
  options: { allowFailure?: boolean; env?: Record<string, string>; mutates?: boolean } = {},
) {
  if (cf.dryRun) {
    console.log(`  [dry-run] wrangler ${args.join(" ")}`);
    return { ok: true, stdout: "", stderr: "" };
  }
  return run(["bunx", "wrangler", ...args], { cwd: worker.cwd, allowFailure: options.allowFailure, env: options.env });
}

/** First JSON value in wrangler output (it may print banners or warnings around it). */
function parseJson<T>(text: string): T | null {
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  try {
    return JSON.parse(text.slice(start)) as T;
  } catch {
    return null;
  }
}

/** D1 Time Travel bookmark of the database right now: the restore point taken before migrations. */
export function d1Bookmark(cf: Cf, worker: Worker, database: string): string {
  if (cf.dryRun) {
    console.log(`  [dry-run] wrangler d1 time-travel info ${database} --json`);
    return "<bookmark>";
  }
  const out = wrangler(cf, worker, ["d1", "time-travel", "info", database, "--json", "-c", worker.config]);
  const bookmark = parseJson<{ bookmark?: string }>(out.stdout)?.bookmark;
  if (!bookmark) throw new Error(`wrangler d1 time-travel info ${database} returned no bookmark`);
  return bookmark;
}

/** Migration files in `drizzle/` not yet recorded in the remote `d1_migrations` table. */
export function pendingMigrations(cf: Cf, worker: Worker, database: string): string[] {
  const local = readdirSync(join(worker.cwd, "drizzle"))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  if (cf.dryRun) return local;
  const out = wrangler(
    cf,
    worker,
    [
      "d1",
      "execute",
      database,
      "--remote",
      "--json",
      "-c",
      worker.config,
      "--command",
      "select name from d1_migrations",
    ],
    {
      allowFailure: true,
    },
  );
  // A database that never had a migration has no d1_migrations table: everything is pending.
  const applied = out.ok
    ? (parseJson<{ results: { name: string }[] }[]>(out.stdout) ?? []).flatMap((r) => r.results.map((m) => m.name))
    : [];
  return local.filter((name) => !applied.includes(name));
}

export function applyMigrations(cf: Cf, worker: Worker, database: string): void {
  wrangler(cf, worker, ["d1", "migrations", "apply", database, "--remote", "-c", worker.config]);
}

/**
 * A preview slot's API Worker is new, so it holds none of the production secrets, and better-auth would sign its
 * sessions with its public default secret. Run before the slot's deploy: gives the Worker its own random
 * `BETTER_AUTH_SECRET` (generated here, passed on stdin, never printed; wrangler creates a new slot's Worker for it)
 * when it has none; an existing one is kept, so sessions survive redeploys. Other secrets of a slot (sandbox
 * payments, cashbook) stay a human step: `wrangler secret put <NAME> --name <worker>`.
 */
export function ensureAuthSecret(cf: Cf, worker: Worker): "kept" | "created" {
  if (cf.dryRun) {
    console.log(
      `  [dry-run] wrangler secret put BETTER_AUTH_SECRET -c ${worker.config} (only when the Worker has none)`,
    );
    return "created";
  }
  // A slot deployed for the first time has no Worker yet: the list fails and the secret creates it.
  const list = wrangler(cf, worker, ["secret", "list", "-c", worker.config, "--format", "json"], {
    allowFailure: true,
  });
  const names = (parseJson<{ name?: string }[]>(list.stdout) ?? []).map((secret) => secret.name);
  if (names.includes("BETTER_AUTH_SECRET")) return "kept";
  const value = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const child = spawnSync("bunx", ["wrangler", "secret", "put", "BETTER_AUTH_SECRET", "-c", worker.config], {
    cwd: worker.cwd,
    env: process.env,
    input: value,
    encoding: "utf8",
  });
  if (child.status !== 0) throw new Error(`wrangler secret put BETTER_AUTH_SECRET for ${worker.name} failed`);
  return "created";
}
