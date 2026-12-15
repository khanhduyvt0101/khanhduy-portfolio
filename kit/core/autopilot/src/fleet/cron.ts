/**
 * 5-field cron expressions (UTC) as the fleet lanes read them: lists, ranges, steps, `*`, month/day names, day of
 * week 0-7. Day of month and day of week combine like classic cron: when both are restricted, either one matches.
 */
const NAMES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

export type Cron = {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
};

function field(text: string, min: number, max: number, what: string): Set<number> {
  const out = new Set<number>();
  const num = (v: string) => {
    const n = NAMES[v.toLowerCase()] ?? Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`cron ${what}: bad value "${v}"`);
    return n;
  };
  for (const part of text.split(",")) {
    const [range, stepText] = part.split("/") as [string, string | undefined];
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`cron ${what}: bad step "${part}"`);
    let lo: number;
    let hi: number;
    if (range === "*") [lo, hi] = [min, max];
    else if (range.includes("-")) {
      const [a, b] = range.split("-") as [string, string];
      [lo, hi] = [num(a), num(b)];
    } else {
      lo = num(range);
      hi = stepText === undefined ? lo : max;
    }
    if (lo > hi) throw new Error(`cron ${what}: bad range "${part}"`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): Cron {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`cron "${expr}": needs 5 fields`);
  const [mi, ho, dm, mo, dw] = f as [string, string, string, string, string];
  const dow = field(dw, 0, 7, "day of week");
  if (dow.has(7)) dow.add(0);
  return {
    minute: field(mi, 0, 59, "minute"),
    hour: field(ho, 0, 23, "hour"),
    dom: field(dm, 1, 31, "day of month"),
    month: field(mo, 1, 12, "month"),
    dow,
    domAny: dm === "*" || dm.startsWith("*/"),
    dowAny: dw === "*" || dw.startsWith("*/"),
  };
}

export function matches(c: Cron, t: Date): boolean {
  if (!c.minute.has(t.getUTCMinutes()) || !c.hour.has(t.getUTCHours()) || !c.month.has(t.getUTCMonth() + 1))
    return false;
  const dom = c.dom.has(t.getUTCDate());
  const dow = c.dow.has(t.getUTCDay());
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return dow;
  if (c.dowAny) return dom;
  return dom || dow;
}

const MIN = 60_000;

/** Firing minutes (ms) in `(fromMs, toMs]`, oldest first. */
export function firings(c: Cron, fromMs: number, toMs: number, limit = 10_000): number[] {
  const out: number[] = [];
  for (let t = Math.floor(fromMs / MIN) * MIN + MIN; t <= toMs && out.length < limit; t += MIN)
    if (matches(c, new Date(t))) out.push(t);
  return out;
}

/** The first firing minute after `fromMs` within `horizonMs` (default 32 days), else null. */
export function nextFiring(c: Cron, fromMs: number, horizonMs = 32 * 86_400_000): number | null {
  for (let t = Math.floor(fromMs / MIN) * MIN + MIN; t <= fromMs + horizonMs; t += MIN) {
    // skip whole hours/days that cannot match (keeps a weekly look-ahead cheap)
    const d = new Date(t);
    if (!c.month.has(d.getUTCMonth() + 1) || !c.hour.has(d.getUTCHours())) {
      t = Math.floor(t / 3_600_000) * 3_600_000 + 3_600_000 - MIN;
      continue;
    }
    if (matches(c, d)) return t;
  }
  return null;
}

/** Shortest gap between two firings in the next 8 days (ms), for TTLs; 1 day when it fires at most once. */
export function period(c: Cron, fromMs: number): number {
  const a = nextFiring(c, fromMs, 8 * 86_400_000);
  if (a === null) return 86_400_000;
  const b = nextFiring(c, a, 8 * 86_400_000);
  return b === null ? 86_400_000 : b - a;
}
