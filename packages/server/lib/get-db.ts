import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema.ts";

/** Drizzle client on the `DB` (D1) binding. */
export function getDb() {
  return drizzle(env.DB, { schema });
}
