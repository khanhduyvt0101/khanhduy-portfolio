/**
 * Live status of the alley (`status:v1` in the `STATUS` KV namespace), pushed by the owner's Mac mini
 * (`~/.hermes/scripts/khanhduy-status-push.sh`). The site only reads it; the Mac mini is never reachable from here.
 * Everything is validated: a missing, malformed or old value gives an honest degraded state, never invented data.
 */

export type AppStatus = "up" | "down" | "beta";

export interface StatusApp {
  id: string;
  status: AppStatus;
  version: string;
  lastRelease: string;
}

export interface StatusLogEntry {
  /** kd-01..kd-09 = a house; kd-00 = this site. */
  id: string;
  version: string;
  date: string;
  /** "web" = a production web deploy (counted in `releasesBreakdown.web`), "app" = an app release. */
  kind: "app" | "web";
}

export interface Status {
  updatedAt: string;
  uptimeDays: number;
  /** Real production releases in `releasesMonth`: direct app releases, web deploys, App Store go-lives. */
  releasesThisMonth: number;
  /** YYYY-MM (Saigon) the release count belongs to. */
  releasesMonth: string;
  releasesBreakdown: { apps: number; web: number; appStore: number } | null;
  apps: StatusApp[];
  log: StatusLogEntry[];
}

/** Older than this, the workshop light dims and the plate says when the Mac mini was last heard from. */
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
export const STATUS_KEY = "status:v1";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const str = (v: unknown, max = 40) => (typeof v === "string" ? v.slice(0, max) : "");
const validDate = (v: unknown) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : "");
const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
const appId = (v: unknown) => (typeof v === "string" && /^kd-0[1-9]$/.test(v) ? v : "");
const logId = (v: unknown) => (typeof v === "string" && /^kd-0[0-9]$/.test(v) ? v : "");

/** "2026-12" of an ISO time, in Saigon. */
function saigonMonth(iso: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    timeZone: "Asia/Ho_Chi_Minh",
  }).formatToParts(Date.parse(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}`;
}

/** "8 releases shipped in Dec": what the number is, named honestly. */
export function releasesLabel(status: Pick<Status, "releasesThisMonth" | "releasesMonth">): string {
  const month = new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" }).format(
    Date.parse(`${status.releasesMonth}-15T00:00:00Z`),
  );
  const n = status.releasesThisMonth;
  return `${n} ${n === 1 ? "release" : "releases"} shipped in ${month}`;
}

/** "app updates 2 · web deploys 6": where the count comes from. */
export function releasesDetail(status: Pick<Status, "releasesBreakdown">): string {
  const b = status.releasesBreakdown;
  if (!b) return "";
  return [
    b.apps ? `${b.apps} app ${b.apps === 1 ? "update" : "updates"}` : "",
    b.appStore ? `${b.appStore} App Store ${b.appStore === 1 ? "release" : "releases"}` : "",
    b.web ? `${b.web} web ${b.web === 1 ? "deploy" : "deploys"}` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/** A trusted shape from whatever KV holds; null when it is not a status document at all. */
export function parseStatus(raw: unknown): Status | null {
  if (!isRecord(raw) || !validDate(raw.updatedAt)) return null;
  const apps = (Array.isArray(raw.apps) ? raw.apps : []).flatMap((a): StatusApp[] => {
    if (!isRecord(a) || !appId(a.id)) return [];
    const status = a.status === "up" || a.status === "down" || a.status === "beta" ? a.status : null;
    if (!status) return [];
    return [{ id: appId(a.id), status, version: str(a.version), lastRelease: validDate(a.lastRelease) }];
  });
  const log = (Array.isArray(raw.log) ? raw.log : []).flatMap((e): StatusLogEntry[] =>
    isRecord(e) && logId(e.id) && validDate(e.date)
      ? [{ id: logId(e.id), version: str(e.version), date: str(e.date), kind: e.kind === "web" ? "web" : "app" }]
      : [],
  );
  return {
    updatedAt: String(raw.updatedAt),
    uptimeDays: count(raw.uptimeDays),
    releasesThisMonth: count(raw.releasesThisMonth),
    releasesMonth:
      typeof raw.releasesMonth === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(raw.releasesMonth)
        ? raw.releasesMonth
        : saigonMonth(String(raw.updatedAt)),
    releasesBreakdown: isRecord(raw.releasesBreakdown)
      ? {
          apps: count(raw.releasesBreakdown.apps),
          web: count(raw.releasesBreakdown.web),
          appStore: count(raw.releasesBreakdown.appStore),
        }
      : null,
    apps,
    log: log.slice(0, 24),
  };
}

export function isStale(status: Status | null, now: number): boolean {
  return !status || now - Date.parse(status.updatedAt) > STALE_AFTER_MS;
}

interface StatusKv {
  get(key: string, options: { type: "json"; cacheTtl?: number }): Promise<unknown>;
}

/** Reads `status:v1` with a 60 s edge cache. Any failure is "no data", never an error page. */
export async function readStatus(kv: StatusKv | undefined): Promise<Status | null> {
  if (!kv) return null;
  try {
    return parseStatus(await kv.get(STATUS_KEY, { type: "json", cacheTtl: 60 }));
  } catch {
    return null;
  }
}

export type Sky = "blue-hour" | "night" | "late-night" | "pre-dawn";

/** The sky's colour grade by the hour in Saigon. The alley is lit for night, so daytime shows the blue hour. */
export function skyAt(now: number): Sky {
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: "Asia/Ho_Chi_Minh" }).format(now),
  );
  if (hour >= 20) return "night";
  if (hour < 3) return "late-night";
  if (hour < 6) return "pre-dawn";
  return "blue-hour";
}

/** "13 Dec 2026" in Saigon time (stable between server and browser). */
export function shortDate(iso: string): string {
  if (!iso) return "";
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Ho_Chi_Minh",
  }).format(Date.parse(iso));
}

/** "13 Dec 2026, 23:59 ICT" */
export function stampTime(iso: string): string {
  const time = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "Asia/Ho_Chi_Minh",
  }).format(Date.parse(iso));
  return `${shortDate(iso)}, ${time} ICT`;
}
