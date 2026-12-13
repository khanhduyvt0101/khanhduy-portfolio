# packages/website

Worker `khanhduy-portfolio-web`: Khanh Duy's portfolio, "Hẻm KD": a photoreal miniature Saigon alley at night where
each lit house is one of his apps (stamp cards, ship log of postmarks). React Router 8 SSR on Cloudflare Workers,
Motion + Lenis, Tailwind 4 (404 page). No database, API or secrets; one read-only KV (`STATUS`, live status).

| Need | Where |
|---|---|
| Routes, shell, 404 | `app/routes.ts`, `app/routes/`, `app/root.tsx` (error boundary = glass 404) |
| The alley | `components/alley/` (`hem.tsx` page, `data.ts` houses + measured sign/door rects, CSS per area); images in `public/alley/` (Codex-generated, AVIF + WebP) |
| Live status | `lib/status.ts` (KV `status:v1`, 60 s edge cache, stale after 24 h); pushed by the Mac mini `~/.hermes/scripts/khanhduy-status-push.sh` |
| Products, copy | `lib/profile.ts` |
| SEO | `lib/seo.ts`, routes `robots-txt`, `sitemap-xml`, `llms-txt`; OG PNGs in `public/` |
| Analytics (watch only, no third party) | `lib/telemetry.ts`, `lib/link-events.ts`, `components/watch-init.tsx`, privacy text `lib/privacy.ts` (`../../docs/analytics.md`) |
| Apex -> www, headers | `workers/app.ts`, `public/_headers` |
| Deploy | `scripts/` (`preview`, `deploy:production`, `smoke`) |

Rules

- Canonical origin `https://www.khanhduy.com`; keep copy in server-rendered HTML (crawlable without JavaScript).
- Motion: only `transform`/`opacity` animate; pan mode (`PAN_QUERY` in `hem.tsx` = the media queries in `alley.css`)
  vs. the phone/reduced-motion strip. Check every size in `../../docs/DESIGN.md` by hand after layout changes.
- Design: `../../docs/DESIGN.md`; product rules: `../../docs/PRODUCT.md`. Never invent products or claims.
- Static files go in `public/`; product logos in `assets/products/`.

Essential flows (tests in `test/`): SEO surface (`seo.test.ts`), old URLs and headers (`worker.test.ts`), no
analytics cookie + link events (`link-events.test.ts`), live status honesty (`status.test.ts`), deploy routing and watch key injection (`worker-config.test.ts`). Add a test only under
`.agents/skills/kit-testing/SKILL.md`.

Commands: `bun run dev`, `bun run typecheck`, `bun run test`, `bun run build`; preview without DNS:
`bun run preview <slot> --workers-dev khanhduyvt0101`.
