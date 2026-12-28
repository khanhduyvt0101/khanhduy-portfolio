/**
 * Usage rechecks of shipped features (`docs/standards/product-decisions.md` rule 5). The feature list keeps an item's
 * query in a fenced block whose first line is ```` ```sql recheck <item id> <date> ````. A boxed session cannot read
 * Watch, so the host runs every block whose date has passed and the weekly `growth` job gets the numbers in its briefing.
 * `REAL_FILTER` in a query stands for `REAL_USERS_SQL` (the events table unaliased).
 */
import { REAL_USERS_SQL } from "./growth.ts";

export const FEATURE_LIST = "docs/features.md";
/** More due than this: the oldest dates first, the rest next week. */
const MAX_RUN = 12;
const MAX_ROWS = 5;
const BLOCK = /^```sql recheck (\S{1,60}) (\d{4}-\d\d-\d\d)[ \t]*\n([\s\S]*?)^```/gm;

export type Recheck = { id: string; date: string; sql: string };

export function recheckBlocks(markdown: string): Recheck[] {
  return [...markdown.matchAll(BLOCK)].map(([, id = "", date = "", sql = ""]) => ({
    id,
    date,
    sql: sql.trim().replace(/;$/, "").replaceAll("REAL_FILTER", REAL_USERS_SQL),
  }));
}

const HOW = `Usage of shipped features, read by the host just now with the queries in ${FEATURE_LIST}. For each item under \`due\`: judge the numbers by the item's own written target and add the date, the numbers and the verdict to its Result. Judged (kept, changed, reverted): delete the words after \`\`\`sql, so it is not read again. Too few people to judge: "keep collecting" and a new date in the block, 28 days on. NOT READ: say so in \`summary\`, never count it as zero.`;

export async function recheckBrief(
  markdown: string,
  read: (sql: string) => Promise<{ rows: Record<string, unknown>[] }>,
  today = new Date().toISOString().slice(0, 10),
): Promise<Record<string, unknown>> {
  const all = recheckBlocks(markdown).sort((a, b) => a.date.localeCompare(b.date));
  const due = all.filter((b) => b.date <= today);
  const next = all.find((b) => b.date > today);
  const later = next ? { next: `${next.id} ${next.date}` } : {};
  if (!due.length) return { due: [], ...later };
  const lines: string[] = [];
  for (const b of due.slice(0, MAX_RUN)) {
    try {
      const { rows } = await read(b.sql);
      const values = rows.slice(0, MAX_ROWS).flatMap((r) => Object.values(r));
      // counts only: text of an event can come from outsiders
      if (values.some((v) => v !== null && typeof v !== "number")) throw new Error("the query returns text");
      lines.push(`${b.id} (due ${b.date}): ${rows.length ? JSON.stringify(rows.slice(0, MAX_ROWS)) : "no rows"}`);
    } catch (e) {
      lines.push(`${b.id} (due ${b.date}): NOT READ (${e instanceof Error ? e.message : "error"})`);
    }
  }
  return { how: HOW, due: lines, ...(due.length > MAX_RUN ? { waiting: due.length - MAX_RUN } : {}), ...later };
}
