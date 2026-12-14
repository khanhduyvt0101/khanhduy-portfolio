import { index, type RouteConfig, route } from "@react-router/dev/routes";

/**
 * The portfolio's URLs (same as the Next.js export): `/` and its SEO files. Static files (models, images, the
 * Open Graph images) are served from `public/` before the Worker runs. Unknown paths render the
 * 404 page from the root error boundary.
 */
export default [
  index("routes/home.tsx"),
  route("go/:channel/:campaign?/:content?", "routes/go.ts"),
  route("touch", "routes/touch.ts"),
  route("robots.txt", "routes/robots-txt.ts"),
  route("indexnow.txt", "routes/indexnow-txt.ts"),
  route("sitemap.xml", "routes/sitemap-xml.ts"),
  route("llms.txt", "routes/llms-txt.ts"),
  route("healthz", "routes/healthz.ts"),
  route("api/contact", "routes/api-contact.ts"),
  route("*", "routes/not-found.tsx"),
] satisfies RouteConfig;
