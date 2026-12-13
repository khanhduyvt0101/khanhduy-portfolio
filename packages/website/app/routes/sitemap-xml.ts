import { profileUpdatedAt } from "~/lib/profile.ts";
import { sitemapPaths, siteUrl } from "~/lib/seo.ts";

/** Same entries as the Next.js sitemap: the home page with its portrait, monthly, priority 1. */
export function loader() {
  const lastmod = new Date(profileUpdatedAt).toISOString();
  const urls = sitemapPaths
    .map((path) =>
      [
        "<url>",
        `<loc>${siteUrl}${path === "/" ? "" : path}</loc>`,
        "<image:image>",
        `<image:loc>${siteUrl}/avatar.webp</image:loc>`,
        "</image:image>",
        `<lastmod>${lastmod}</lastmod>`,
        "<changefreq>monthly</changefreq>",
        "<priority>1</priority>",
        "</url>",
      ].join("\n"),
    )
    .join("\n");
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n${urls}\n</urlset>\n`;
  return new Response(body, {
    headers: { "content-type": "application/xml", "cache-control": "public, max-age=0, must-revalidate" },
  });
}
