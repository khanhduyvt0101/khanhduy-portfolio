# packages/website

Website Worker `khanhduy-portfolio-web`: React Router 8 with SSR on Cloudflare Workers, Tailwind 4, shadcn components.
It has no database and no secrets: data comes from the API (`API_URL`, session cookie on the parent domain).

| Need | Where |
|---|---|
| Routes | `app/routes.ts`, one file per route in `app/routes/` |
| Shell, head, error boundary | `app/root.tsx` (loader passes public config to the browser) |
| SEO | `lib/seo.ts` (`pageMeta` in every route's `meta`), `app/routes/robots-txt.ts`, `app/routes/sitemap-xml.ts`, `app/routes/indexnow-txt.ts` |
| Tracked links | `/go/<channel>/<campaign>` (`app/routes/go.ts`, also sets the HttpOnly touch cookies); first and last touch: `rememberFirstTouch` in `lib/telemetry.ts` (set by `POST /touch`, `app/routes/touch.ts`, HttpOnly so Safari keeps them); post links: `goLink` in `util/lib/attribution.ts`; app download links: `handoffLink` in `lib/api.ts` |
| UI primitives | `components/ui/` (shadcn; add with `bunx shadcn@latest add <name>`) |
| API calls, auth | `lib/api.ts`, `lib/auth-client.ts` |
| Telemetry | `lib/telemetry.ts` (browser seam), `workers/app.ts` + `app/entry.server.tsx` (SSR errors); events: `@khanhduy-portfolio/util/events` |
| Feedback | `components/feedback.tsx` (widget from `kit/core/feedback`) |

Rules

- Every public page exports `meta` built with `pageMeta` and is listed in `sitemap-xml.ts`.
- Prices and plan names come from `@khanhduy-portfolio/util/plans`; legal pages state the company from `@khanhduy-portfolio/util/product`.
- Loaders run on the Worker: read config from `cloudflare:workers` `env`, never ship a secret to the browser.
- Track with `track` from `lib/telemetry.ts` (production only; skill `kit-tracking`); no other analytics script.

Essential flows: none yet (the flows are tested in the server). Add a test only under
`.agents/skills/kit-testing/SKILL.md`.

Commands: `bun run dev` (port 5173, API on 8787), `bun run typecheck`, `bun run build`.
Gates: `bun run gate:fast|full|deploy|extended` from the repo root.
