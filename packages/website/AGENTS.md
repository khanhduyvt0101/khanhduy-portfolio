# packages/website

Worker `khanhduy-portfolio-web`: Khanh Duy's portfolio, a 3D desk at night (three.js, Kenney CC0 models) toured by
scrolling. React Router 8 SSR on Cloudflare Workers, Tailwind 4, shadcn. No database, API or secrets.

| Need | Where |
|---|---|
| Routes, shell, 404 | `app/routes.ts`, `app/routes/`, `app/root.tsx` (error boundary = glass 404) |
| The desk | `components/room/` (scene is client-only, lazy after mount) |
| Products, copy | `lib/profile.ts` |
| SEO | `lib/seo.ts`, routes `robots-txt`, `sitemap-xml`, `llms-txt`; OG PNGs in `public/` |
| Analytics (watch only, no third party) | `lib/telemetry.ts`, `lib/link-events.ts`, `components/watch-init.tsx`, privacy text `lib/privacy.ts` (`../../docs/analytics.md`) |
| Apex -> www, headers | `workers/app.ts`, `public/_headers` |
| Deploy | `scripts/` (`preview`, `deploy:production`, `smoke`) |

Rules

- Canonical origin `https://www.khanhduy.com`; keep copy in server-rendered HTML (crawlable without WebGL).
- Design: `../../docs/DESIGN.md`; product rules: `../../docs/PRODUCT.md`. Never invent products or claims.
- Static files go in `public/`; product logos in `assets/products/`.

Essential flows (tests in `test/`): SEO surface (`seo.test.ts`), old URLs and headers (`worker.test.ts`), no
analytics cookie + link events (`link-events.test.ts`), deploy routing and watch key injection (`worker-config.test.ts`). Add a test only under
`.agents/skills/kit-testing/SKILL.md`.

Commands: `bun run dev`, `bun run typecheck`, `bun run test`, `bun run build`; preview without DNS:
`bun run preview <slot> --workers-dev khanhduyvt0101`.
