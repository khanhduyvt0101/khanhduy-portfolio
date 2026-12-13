import { touchResponse } from "@khanhduy-portfolio/util/attribution";
import { product } from "@khanhduy-portfolio/util/product";

/**
 * `POST /touch` `{url, referrer}`: sets the first and last touch as HttpOnly cookies from this site's own server, so
 * Safari keeps them 90 days (a cookie written by page script lasts 7 days there). Called by the page only while
 * tracking is allowed (`lib/telemetry.ts` `rememberFirstTouch`); Do Not Track / Global Privacy Control set nothing.
 * `DELETE /touch` deletes both (opt-out). Answers 204 with no body; never cached. Code: kit/core/attribution
 * `touchResponse`.
 */
export async function action({ request }: { request: Request }) {
  return (await touchResponse(request, { ownDomain: product.domain })) ?? new Response(null, { status: 404 });
}
