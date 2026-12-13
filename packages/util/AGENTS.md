# packages/util

Shared by the server and the website: zod schemas, the API contract, pure functions. No I/O, no Node or Worker APIs,
no React.

- One topic per file in `lib/`; import as `@khanhduy-portfolio/util/<file>` (wildcard export, no index file).
- `lib/api.ts` is the contract: a route's path and its request/response schemas live here before either side uses them.
- `lib/events.ts` is the event catalogue: add an event there before tracking it (skill `kit-tracking`).
- `lib/plans.ts` is the plan catalogue; prices shown on the website and plans accepted by checkout come from it.
- Check: `bun run typecheck`. Gates: `bun run gate:fast|full|deploy|extended` from the repo root.

Essential flows: none yet. Add a test only under `.agents/skills/kit-testing/SKILL.md`; it goes next to the
consumer (the server tests run it).
