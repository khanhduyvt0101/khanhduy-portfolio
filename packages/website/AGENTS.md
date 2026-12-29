# packages/website

Worker `khanhduy-portfolio-web`: Khanh Duy's portfolio, "Mini": his desk at night in Saigon. Seven glass-and-aluminium
app tiles lie on the mat; drop one on the Mac mini and that app boots on its device (display, iPhone, Watch).
React Router 8 SSR on Cloudflare Workers, three.js (WebGPU, WebGL2 fallback) + Rapier, lazy-loaded; Tailwind 4 (404
page). No database; one read-only KV (`STATUS`, live status); one route, `POST /api/contact` (footer contact form ->
kit feedback service via service binding `FEEDBACK`, secret `FEEDBACK_SERVER_KEY`; `lib/contact.ts`). English only (`test/english-only`).

| Need | Where |
|---|---|
| Routes, shell, 404 | `app/routes.ts`, `app/routes/`, `app/root.tsx` (error boundary = glass 404) |
| The desk | `components/mini/` (`mini-page.tsx` page + HUD, `sections.tsx` + `sections.css` docked card and app list, `footer.tsx` + `footer.css` footer, `apps.ts`, `layout.ts` framing + time of day, `tier.ts`); `scene/` = the lazy engine (`engine.ts` renderer + loop, `director.ts` drag/dock/opening, `physics.ts` Rapier, `gpu-loss.ts` lost GPU: one restart on WebGL2 with a new canvas, then the poster; devices, tiles, room, environment, screens); sound: `scene/sound.ts` (owned by the page: gesture unlock, rain, clacks, fades) + lazy `lofi.ts`/`lofi-score.ts` (generative lofi, synthesised; no audio files) |
| Desk images | `public/mini/` (`tex/` Codex textures, `shots/` real screenshots, `poster-<part>-<l\|p>` server posters rendered from the scene) |
| Live status | `lib/status.ts` (KV `status:v1`, 60 s edge cache, stale after 24 h); pushed by the Mac mini `~/.hermes/scripts/khanhduy-status-push.sh` |
| Pages stored at the release | `lib/stored-pages.ts`, `scripts/store-pages.ts`: home (time of day x status fresh or old), 404 and the text files lie at the edge, `workers/app.ts` fills in the time; the rest is rendered. Keeps the Worker under the free plan's 10 ms CPU. A newer live status than at the release is rendered per request again: after the push job is switched on, release or store the status another way |
| Products, copy | `lib/profile.ts` |
| SEO | `lib/seo.ts`, routes `robots-txt`, `sitemap-xml`, `llms-txt`; OG PNGs in `public/` |
| Analytics (watch only, no third party) | `lib/telemetry.ts`, `lib/link-events.ts`, `components/watch-init.tsx` (`../../docs/analytics.md`) |
| Contact form | `components/mini/contact-dialog.tsx` (native `<dialog>`), `app/routes/api-contact.ts`, `lib/contact.ts` (limits, honeypot, origin, feedback meta; `diagnostics.name/topic` feed the owner's Telegram forward) |
| Apex -> www, headers | `workers/app.ts`, `public/_headers` |
| Deploy | `scripts/` (`preview`, `deploy:production`, `smoke`) |

Rules

- Canonical origin `https://www.khanhduy.com`; keep copy in server-rendered HTML (crawlable without JavaScript).
- Motion: only `transform`/`opacity` animate in the DOM. Tiers (`tier.ts`): high, low, reduced motion (no physics,
  tiles in a row), none (poster + HTML list). `?tier=`, `?part=` and `?gl=webgl` force them for QA; `?debug`
  exposes `window.__miniTiles()` and `window.__miniAudio` (`state()`, `record(s)`, offline `render(s)`). Check every size in `../../docs/DESIGN.md` by hand after layout changes.
- Posters: after a scene change re-render `public/mini/poster-*` from `/?poster&part=<part>` (empty desk) so the
  canvas cross-fades over an identical frame.
- Design: `../../docs/DESIGN.md`; product rules: `../../docs/PRODUCT.md`. Never invent products or claims.
- Static files go in `public/`; product logos in `assets/products/`.

Essential flows (tests in `test/`): SEO surface (`seo.test.ts`), old URLs and headers (`worker.test.ts`), no
analytics cookie + link events (`link-events.test.ts`), live status honesty (`status.test.ts`), contact form validation and bot drop (`contact.test.ts`), English only (`english-only.test.ts`), deploy routing and watch key injection (`worker-config.test.ts`), mobile tier, pixel ratio and WebGL2 choice (`tier.test.ts`). Add a test only under
`.agents/skills/kit-testing/SKILL.md`.

Commands: `bun run dev`, `bun run typecheck`, `bun run test`, `bun run build`; preview without DNS:
`bun run preview <slot> --workers-dev khanhduyvt0101`.
