import { type FunnelRow, funnelSql, type GrowthSettings } from "./growth.ts";

const MAX_PAGES = 16;

function isFunnelRow(row: Record<string, unknown>): row is Record<string, unknown> & FunnelRow {
  return (
    typeof row.d === "string" &&
    typeof row.ts === "number" &&
    typeof row.event === "string" &&
    ["ftc", "ftcamp", "us", "uc", "ucont", "ch2", "camp2", "refp", "ref", "url", "ua"].every(
      (key) => row[key] == null || typeof row[key] === "string",
    )
  );
}

export async function readFunnelRows(
  settings: GrowthSettings,
  now: number,
  read: (query: string) => Promise<{ rows: Record<string, unknown>[]; truncated: boolean }>,
): Promise<FunnelRow[]> {
  const rows: FunnelRow[] = [];
  let after: { ts: number; uuid: string } | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await read(funnelSql(settings, now, after));
    for (const row of page.rows) {
      if (!isFunnelRow(row)) throw new Error("Watch returned an invalid funnel row");
      rows.push(row);
    }
    if (!page.truncated) return rows;
    const last = page.rows.at(-1);
    if (typeof last?.ts !== "number" || !Number.isSafeInteger(last.ts) || typeof last.uuid !== "string") {
      throw new Error("Watch truncated the funnel without a valid continuation cursor");
    }
    if (after && (last.ts < after.ts || (last.ts === after.ts && last.uuid <= after.uuid))) {
      throw new Error("Watch funnel pagination did not advance");
    }
    after = { ts: last.ts, uuid: last.uuid };
  }
  throw new Error(`Watch funnel exceeds ${MAX_PAGES} pages; shorten the growth window`);
}
