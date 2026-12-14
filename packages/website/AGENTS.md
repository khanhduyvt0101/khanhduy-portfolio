# packages/website

Worker `khanhduy-portfolio-web`: Khanh Duy's portfolio, "Den": one scroll through a film of his Mac mini at night,
a dive through its status LED into a corridor with one bay per app (live LED each), out at dawn. React Router 8 SSR
on Cloudflare Workers, WebCodecs + mp4box film scrubber, three.js live corridor (high tier), Lenis, Tailwind 4 (404,
footer). No database, API or secrets; one read-only KV (`STATUS`, live status). All copy English only.

| Need | Where |
|---|---|
| Routes, shell, 404 | `app/routes.ts`, `app/routes/`, `app/root.tsx` (error boundary = glass 404) |
| The page | `components/den/`: `copy.ts` (every string), `den-page.tsx` (SSR sections at their scroll progress), `den-stage.tsx` (fixed stage: poster, film, live canvas, stills; one rAF loop), `den.css` |
| Tiers | `lib/tier.ts`: `high` film + live WebGL corridor, `low` (phones, coarse pointer, weak GPU) film only and no three.js, `still` (reduced motion) nine stills; `?tier=high\|low\|still` |
| Film | `components/den/film-player/` (mp4box demux, WebCodecs ±12-frame GOP cache, `<video>` all-intra fallback; `?film=av1\|h264\|video`); files `public/den/film/`, stills `public/den/stills/`, made by `scripts/encode-film.ts` from `scripts/render-film.ts` output |
| 3D scene | `components/den/scene/` (`timeline.ts` progress -> shot/frame, `stage.ts`, `live.ts`, `interact.ts` slab tilt + click, `film.ts` = `/?render` for the film renderer) |
| Live status | `lib/status.ts` (KV `status:v1`, 60 s edge cache, stale after 24 h); pushed by the Mac mini `~/.hermes/scripts/khanhduy-status-push.sh` |
| Products, copy | `lib/profile.ts` |
| SEO | `lib/seo.ts`, routes `robots-txt`, `sitemap-xml`, `llms-txt`; OG PNGs in `public/` |
| Analytics (watch only, no third party) | `lib/telemetry.ts`, `lib/link-events.ts`, `components/watch-init.tsx`, privacy text `lib/privacy.ts` (`../../docs/analytics.md`) |
| Apex -> www, headers | `workers/app.ts`, `public/_headers` |
| Deploy | `scripts/` (`preview`, `deploy:production`, `smoke`) |

Rules

- Canonical origin `https://www.khanhduy.com`; keep copy in server-rendered HTML (crawlable without JavaScript).
- Motion: only `transform`/`opacity` animate; the server renders the neutral page and the tier is picked after
  hydration (no CLS, no mismatch). Close every `VideoFrame` at once; nothing per frame goes through React. Check
  every size in `../../docs/DESIGN.md` by hand after layout changes.
- Design: `../../docs/DESIGN.md`; product rules: `../../docs/PRODUCT.md`. Never invent products or claims.
- Static files go in `public/`; product logos in `assets/products/`.

Essential flows (tests in `test/`): SEO surface (`seo.test.ts`), old URLs and headers (`worker.test.ts`), no
analytics cookie + link events (`link-events.test.ts`), live status honesty (`status.test.ts`), deploy routing and watch key injection (`worker-config.test.ts`), English-only copy (`english-only.test.ts`). Add a test only under
`.agents/skills/kit-testing/SKILL.md`.

Commands: `bun run dev`, `bun run typecheck`, `bun run test`, `bun run build`; preview without DNS:
`bun run preview <slot> --workers-dev khanhduyvt0101`.
