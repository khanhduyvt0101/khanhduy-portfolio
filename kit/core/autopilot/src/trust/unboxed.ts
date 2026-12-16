// Contained runs that ran WITHOUT the OS box because the lever said so (`KIT_CONTAINED_UNBOXED`, standard
// `security.md` rule 13). Each one is recorded here before any work and the owner's digest lists them per kind: the
// lever is never silent. File: `<stateDir>/security/<product>/unboxed.jsonl` (one JSON line per run, 8 days kept).

import { appendFileSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const KEEP_MS = 8 * 86400_000;

type Row = { run: string; job: string; kind: string; at: number };

/** The folder and file, when both are what the runner made (real folders, a regular file or none; never a link). */
function paths(stateDir: string, product: string): { dir: string; file: string } | null {
  const dir = join(stateDir, "security", product);
  const file = join(dir, "unboxed.jsonl");
  for (const d of [join(stateDir, "security"), dir]) {
    const st = lstatSync(d, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) return null;
  }
  const st = lstatSync(file, { throwIfNoEntry: false });
  return st && !st.isFile() ? null : { dir, file };
}

function rows(file: string): Row[] {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        const r = JSON.parse(l) as Row;
        return typeof r.at === "number" && typeof r.kind === "string" ? [r] : [];
      } catch {
        return [];
      }
    });
}

/** Record one unboxed contained run. False when it could not be written: the caller boxes the run after all. */
export function noteUnboxed(stateDir: string, product: string, r: Omit<Row, "at">, now = Date.now()): boolean {
  try {
    mkdirSync(join(stateDir, "security", product), { recursive: true, mode: 0o700 });
    const p = paths(stateDir, product);
    if (!p) return false;
    const all = rows(p.file);
    if (all.length && now - (all[0]?.at ?? now) > KEEP_MS) {
      // drop old rows: a new file renamed over the old one (a reader never sees half a file)
      const tmp = `${p.file}.${process.pid}.tmp`;
      writeFileSync(
        tmp,
        all
          .filter((x) => now - x.at < KEEP_MS)
          .map((x) => `${JSON.stringify(x)}\n`)
          .join(""),
        {
          mode: 0o600,
          flag: "wx",
        },
      );
      renameSync(tmp, p.file);
    }
    appendFileSync(p.file, `${JSON.stringify({ ...r, at: now })}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** The digest line: unboxed contained runs since `since`, per kind (empty when none). */
export function unboxedLines(stateDir: string, product: string, since: number): string[] {
  const p = paths(stateDir, product);
  if (!p) return [`security: the unboxed-run record of ${product} is not a plain file (check the state folder)`];
  const by = new Map<string, number>();
  // per kind/job, so a narrow `job:<id>` lever shows which job ran unboxed
  for (const r of rows(p.file)) if (r.at > since) by.set(`${r.kind}/${r.job}`, (by.get(`${r.kind}/${r.job}`) ?? 0) + 1);
  if (!by.size) return [];
  const list = [...by].map(([k, n]) => `${k} ×${n}`).join(", ");
  return [`security: runs of outsiders' input without the OS box (lever KIT_CONTAINED_UNBOXED): ${list}`];
}
