import { env } from "cloudflare:workers";
import { siteUrl } from "~/lib/seo.ts";

/** Production allows crawling and points at the sitemap; previews and local development disallow everything. */
export function loader() {
  const body =
    env.APP_ENV === "production"
      ? `User-agent: *\nAllow: /\nDisallow: /account\nDisallow: /go/\n\nSitemap: ${siteUrl}/sitemap.xml\n`
      : "User-agent: *\nDisallow: /\n\n# Sitemap: none outside production\n";
  return new Response(body, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" },
  });
}
