/**
 * Pages are rendered once, at the release (`scripts/store-pages.ts`), and lie at the edge as files; the Worker only fills in the time, so an
 * answer costs about a millisecond instead of a rendering (the free plan gives 10). The home page has one file for each time of day,
 * twice: while the live status is fresh and when it is old. What is not stored, and a status newer than the stored one, is rendered as ever.
 */
import { type DayPart, saigonClock12, windowPartAt } from "../components/mini/layout.ts";
import { isStale, type Status } from "./status.ts";

export interface StoredPage {
  status: number;
  headers: [string, string][];
  file: string;
}
export interface StoredPages {
  /** `updatedAt` of the live status the home page was rendered with; null = there was none. */
  statusAt: string | null;
  pages: Record<string, StoredPage>;
}
export const NONE: StoredPages = { statusAt: null, pages: {} };
export const STORE = "/_p";
export const MISSING = "404";
export const homeKey = (part: DayPart, isOld: boolean): string => `/ ${part} ${isOld ? "old" : "fresh"}`;

/** The words of a page that follow the clock, and the marks that stand for them in the stored file. */
export const clockWords = (now: number): [mark: string, word: string][] => [
  ["{{now}}", String(now)],
  ["{{iso}}", new Date(now).toISOString()],
  ["{{clock}}", saigonClock12(now)],
  ["{{year}}", String(new Date(now).getUTCFullYear())],
];

/** Addresses that a route answers, or nobody else than the router. */
const ROUTED = /^\/(?:go|touch|healthz|api|__manifest)(?:[/.]|$)|\.data$|%/i;

/** The stored page of this address, or the 404 page when nothing answers it; null = render it. `status` is asked for the home page only. */
export async function pageFor(
  all: StoredPages,
  request: Request,
  now: number,
  status: () => Promise<Status | null>,
): Promise<StoredPage | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const { pathname, searchParams } = new URL(request.url);
  if (pathname === "/") {
    if (searchParams.has("part") || !Object.keys(all.pages).length) return null;
    const live = await status();
    if ((live?.updatedAt ?? null) !== all.statusAt) return null;
    return all.pages[homeKey(windowPartAt(now), isStale(live, now))] ?? null;
  }
  if (Object.hasOwn(all.pages, pathname)) return all.pages[pathname] ?? null;
  // the router also knows "/Robots.txt" and "/robots.txt/"
  const plain = pathname.toLowerCase().replace(/\/+$/, "");
  if (ROUTED.test(pathname) || !plain || Object.hasOwn(all.pages, plain)) return null;
  return all.pages[MISSING] ?? null;
}

type Files = { fetch(url: URL): Promise<Response> };

export async function answerWith(
  page: StoredPage | null,
  request: Request,
  now: number,
  files: Files | undefined,
): Promise<Response | null> {
  if (!page || !files) return null;
  const file = await files.fetch(new URL(`${STORE}/${page.file}`, request.url));
  if (!file.ok) return null;
  let body = await file.text();
  for (const [mark, word] of clockWords(now)) body = body.replaceAll(mark, word);
  return new Response(request.method === "HEAD" ? null : body, { status: page.status, headers: page.headers });
}
