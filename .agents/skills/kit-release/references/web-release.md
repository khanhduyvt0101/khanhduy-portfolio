## Web (pack `web`; default hosting: Cloudflare Workers)

In the server package: `bun run deploy:production`, preview with `bun run deploy:production --dry-run`
(`<server-package>/scripts/deploy.ts`). It does, in order:

1. Plans: deploys only the Workers whose inputs changed since the release their `/healthz` reports (`--all`: every
   one; pending migrations deploy the API). A Worker it keeps goes on reporting its own older release.
2. Builds the deployed Workers at the same time; their source maps (only theirs) upload in the background in one
   request for the release (the shared uploader, `@kit/watch/bundle`), retried and verified, while the versions
   upload. The first traffic move waits for them (at most 60 s). Maps that still fail are a warning (output,
   `sourceMaps` in the deploy log, a watch warning of the release), wait in the pending queue (`watch sourcemaps
   pending --flush`) and reach the owner through the host's hooks; never a failed release. Any other release
   script uploads maps only with `watch sourcemaps upload <dir> --release R` (exit 0 with a warning on failure).
3. With the API in the release: records a database restore point in `.kit/deploys/`, then applies pending migrations.
4. All deployed Workers at once: uploads a version without traffic, then gives it a small share (10%).
5. Polls health pinned to the new version, then observes (120 s with the API in the release, 45 s without):
   health plus the watch error count of the release. It needs `WATCH_URL` and `WATCH_READ_TOKEN` on the deploying
   machine; without them it decides on health alone and says so.
6. Promotes to 100% (website and app after the API), or sends every Worker of the release back to its previous
   version and exits `5`.
7. Runs `<server-package>/scripts/smoke.ts`, then tags the commit `deploy-<stamp>`. The last line and the deploy log's `timings`
   give the seconds of each phase (preparation, builds, source maps, rollout).

Flags: `--all`, `--observe <s>`, `--max-errors <n>`, `--canary <pct>`, `--allow-dirty`.

A product without such a script needs the same capabilities from its hosting provider, in the same order:
a restore point before the migration; an uploaded version that gets no traffic; a small traffic share; one
wait on health and error rate; promote or return to the previous version. Verify each from the provider's
output. Undoing a migration loses data written since the restore point: stop and ask.
