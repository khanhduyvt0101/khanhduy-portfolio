import { env } from "cloudflare:workers";

/**
 * `GET /indexnow.txt`: the IndexNow key (`INDEXNOW_KEY`, public by design), so search engines accept the URLs the
 * deploy script submits (`kit/core/autopilot/scripts/search.ts submit`). 404 when no key is set.
 */
export function loader() {
  const key = (env as { INDEXNOW_KEY?: string }).INDEXNOW_KEY?.trim();
  if (!key) return new Response("Not found", { status: 404 });
  return new Response(key, { headers: { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex" } });
}
