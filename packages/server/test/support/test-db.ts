/**
 * In-memory SQLite with the real migrations, for tests of D1 code (node:sqlite + Drizzle's sqlite-proxy driver,
 * the same SQL dialect as D1). setup.ts gives every test a fresh one through the `getDb` mock.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "~/lib/schema.ts";

const migrations = join(import.meta.dirname, "../../drizzle");

export function createTestDb() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    sqlite.exec(readFileSync(join(migrations, file), "utf8").replaceAll("--> statement-breakpoint", ""));
  }
  const run = (query: string, params: unknown[], method: string) => {
    const statement = sqlite.prepare(query);
    const args = params as never[];
    if (method === "run") {
      statement.run(...args);
      return { rows: [] };
    }
    if (method === "get") {
      const row = statement.get(...args);
      return { rows: row ? Object.values(row) : undefined };
    }
    return { rows: statement.all(...args).map((row) => Object.values(row)) };
  };
  return drizzle(
    async (query, params, method) => run(query, params, method) as never,
    async (queries) => queries.map((q) => run(q.sql, q.params, q.method)) as never,
    { schema },
  );
}

export const dbState: { current: ReturnType<typeof createTestDb> | null } = { current: null };
