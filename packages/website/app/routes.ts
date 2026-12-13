import { index, layout, type RouteConfig, route } from "@react-router/dev/routes";

export default [
  layout("routes/public-layout.tsx", [
    index("routes/home.tsx"),
    route("pricing", "routes/pricing.tsx"),
    route("privacy", "routes/privacy.tsx"),
    route("terms", "routes/terms.tsx"),
    route("sign-in", "routes/sign-in.tsx"),
    route("account", "routes/account.tsx"),
  ]),
  route("go/:channel/:campaign?/:content?", "routes/go.ts"),
  route("touch", "routes/touch.ts"),
  route("robots.txt", "routes/robots-txt.ts"),
  route("indexnow.txt", "routes/indexnow-txt.ts"),
  route("sitemap.xml", "routes/sitemap-xml.ts"),
  route("llms.txt", "routes/llms-txt.ts"),
  route("healthz", "routes/healthz.ts"),
] satisfies RouteConfig;
