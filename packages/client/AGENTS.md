# packages/client

The signed-in app: a static React SPA (Vite) on `app.khanhduy.com`. It talks to the API only through oRPC and
Better Auth; it has no server code and no database. The public marketing site is `packages/website`.

| Need | Where |
|---|---|
| Entry, providers | `src/main.tsx` (TanStack Query + oRPC provider), `src/app.tsx` (sign-in or the app) |
| API calls | `src/lib/api.ts` (`createApi`, `useOrpc`); procedures live in `server/lib/router.ts` |
| Auth | `src/lib/auth.ts` (Better Auth client, magic link) |
| Which API / env | `src/lib/config.ts` (from the page origin) |
| Telemetry | `src/lib/telemetry.ts` (seam; events: `util/lib/events.ts`) |
| Example page | `src/pages/notes.tsx` (one query, one mutation) |

Rules

- New data need: add a procedure in the server router with a zod input from `@khanhduy-portfolio/util/api`, then call it
  with `useOrpc()`; never a hand-written `fetch` to the API.
- Watch key and host are public build-time vars (`VITE_WATCH_KEY`, `VITE_WATCH_HOST`) of production builds only.
- UI: shadcn/ui + Tailwind as in the website once the app grows (skill `kit-ui`).
- Not used: delete `packages/client` and the `client` key under `platforms.web.paths` in `.kit/manifest.json`; its
  gate steps then drop out.

Essential flows (tests: `test/<name>.test.ts`; the end-to-end call is `server/test/orpc.test.ts`)

- `api`: origin -> API URL; procedures go to `/rpc` with credentials.

Commands: `bun run dev|test|typecheck|build`. Release: never by hand; `server/scripts/deploy.ts` builds `dist/`
(with `healthz.json`) and rolls `khanhduy-portfolio-app` out gradually after the API and website; previews deploy it too.
