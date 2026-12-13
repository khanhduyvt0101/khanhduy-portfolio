import { lt } from "drizzle-orm";
import { getDb } from "./get-db.ts";
import { session, verification } from "./schema.ts";
import { track } from "./telemetry.ts";

/** Crontab of the hourly housekeeping run: must equal `triggers.crons` in wrangler.jsonc. */
export const HOUSEKEEPING_CRON = "17 * * * *";

/**
 * The hourly cron: deletes expired sign-in tokens and sessions. Runs inside the cron monitor
 * `khanhduy-portfolio-api-cron` (worker.ts): a missed or failing run opens a watch issue.
 */
export async function scheduled(): Promise<{ verifications: number; sessions: number }> {
  const now = new Date();
  const db = getDb();
  const verifications = await db
    .delete(verification)
    .where(lt(verification.expiresAt, now))
    .returning({ id: verification.id });
  const sessions = await db.delete(session).where(lt(session.expiresAt, now)).returning({ id: session.id });
  const result = { verifications: verifications.length, sessions: sessions.length };
  track("housekeeping_finished", result, "system");
  return result;
}
