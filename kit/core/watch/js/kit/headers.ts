/**
 * Client-to-own-backend ids (tracking.md, "Client to own backend"): every request from the product's own client to
 * its own API carries the browser's anonymous id and session. The browser seam spreads `watchHeaders()` into its one
 * API client; the server wrapper reads them back with `watchIdsFrom` and labels that request's events and errors
 * with them while nobody is signed in. They only label events of the same anonymous id: persons are merged only by
 * an authenticated `identifyUser`, never from these headers.
 */
export const WATCH_ID_HEADER = "x-watch-id";
export const WATCH_SESSION_HEADER = "x-watch-session";

/** Ids the SDKs mint (uuid v7, `anon-...`): printable, short. Anything else in the header is ignored. */
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export interface WatchIds {
  distinctId?: string;
  sessionId?: string;
}

/** The anonymous id and session a request carries, each only when well-formed. */
export function watchIdsFrom(headers: Pick<Headers, "get">): WatchIds {
  const out: WatchIds = {};
  const id = headers.get(WATCH_ID_HEADER)?.trim();
  const session = headers.get(WATCH_SESSION_HEADER)?.trim();
  if (id && ID.test(id)) out.distinctId = id;
  if (session && ID.test(session)) out.sessionId = session;
  return out;
}
