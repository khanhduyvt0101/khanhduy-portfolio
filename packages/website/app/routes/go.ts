import { goResponse, type LinkClick } from "@khanhduy-portfolio/util/attribution";
import type { Events } from "@khanhduy-portfolio/util/events";
import { product } from "@khanhduy-portfolio/util/product";
import type { Track } from "@kit/watch/kit/events";
import { track as kitTrack } from "@kit/watch/kit/worker";

const track: Track<Events> = kitTrack;

/**
 * `GET /go/<channel>/<campaign>[/<content>][?to=/path]`: the tracked link for posts, profiles, directories and mail
 * (kit/core/docs/standards/tracking.md rule 11). Redirects to the page with UTM parameters (any channel; `to` must be
 * a path on this site) and, unless Do Not Track / Global Privacy Control is on or the client is a crawler, sets the
 * first and last touch as HttpOnly cookies on the product domain in the same response (Safari keeps them 90 days)
 * and sends `link_clicked`. `GET /go/<code>`: a per-post short code (one lowercase word that is not a channel name)
 * lands home tagged `utm_source=video&utm_medium=social&utm_campaign=code&utm_content=<code>&ref=<code>`; set
 * `codes: { campaign }` here to name the campaign. The page's opt-out switch is client-side:
 * `setTrackingAllowed(false)` deletes the cookies through `DELETE /touch`.
 */
export function loader({ request }: { request: Request }) {
  return (
    goResponse(request, {
      ownDomain: product.domain,
      onClick: (click: LinkClick) => track("link_clicked", click),
    }) ?? new Response(null, { status: 404 })
  );
}
