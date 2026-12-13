import { product } from "@khanhduy-portfolio/util/product";
import { sitemapPaths, siteUrl } from "~/lib/seo.ts";

/** `/llms.txt`: a short plain-text map of the public pages for AI assistants (same pages as the sitemap). */
export function loader() {
  const pages = sitemapPaths.map(
    (path) => `- [${path === "/" ? "Home" : path.slice(1)}](${siteUrl}${path === "/" ? "" : path})`,
  );
  const body = `# ${product.name}\n\n> ${product.name} on ${product.domain}.\n\n## Pages\n\n${pages.join("\n")}\n`;
  return new Response(body, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" },
  });
}
