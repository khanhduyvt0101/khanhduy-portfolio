# The signed-in app's gradual release

Linux host, 2026-12-08: a fresh default `kit init product` passed gate fast/full/deploy with `kit doctor` 0 warnings
(no `deploy-not-gradual`). `bun scripts/deploy.ts production --dry-run` lists the app after the API and the
website: build with the release, `wrangler.production.gen.json` for `<id>-app` on `app.<domain>` (assets only, no
vars), upload without traffic, 10%, health `/healthz.json` pinned to the new version, 100% or rollback. The build
emits `healthz.json` with the release. Not run: a real Cloudflare rollout of the app, the preview script live.
Mixed asset versions during the canary are not merged (`mergeImmutableAssets`), the same as the website today.
