# packages/util

Shared by the website and its deploy scripts: product identity, hosts, the health contract, pure functions. No I/O, no Node or Worker APIs,
no React.

- One topic per file in `lib/`; import as `@khanhduy-portfolio/util/<file>` (wildcard export, no index file).
- `lib/api.ts`: the `/healthz` body (there is no API Worker). `lib/hosts.ts`: production website is `www.<domain>`.
- `lib/events.ts` is the event catalogue: add an event there before tracking it (skill `kit-tracking`).
- Check: `bun run typecheck`. Gates: `bun run gate:fast|full|deploy|extended` from the repo root.

Essential flows: none yet. Add a test only under `.agents/skills/kit-testing/SKILL.md`; it goes next to the
consumer (the website tests run it).
