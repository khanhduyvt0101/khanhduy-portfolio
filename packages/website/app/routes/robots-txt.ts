import { env } from "cloudflare:workers";
import { siteUrl } from "~/lib/seo.ts";

/**
 * Production: the Next.js robots.txt, unchanged (allow all, host, sitemap). Previews and local development disallow
 * everything, so a preview is never indexed.
 */
export function loader() {
  const body =
    env.APP_ENV === "production"
      ? `User-Agent: *\nAllow: /\n\nHost: ${siteUrl}\nSitemap: ${siteUrl}/sitemap.xml\n`
      : "User-agent: *\nDisallow: /\n\n# Sitemap: none outside production\n";
  return new Response(body, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=14400, must-revalidate" },
  });
}
