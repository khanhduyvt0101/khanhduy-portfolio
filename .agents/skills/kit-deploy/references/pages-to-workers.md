# Cutover: Cloudflare Pages custom domains -> web pack Workers (manual checklist)

`bun run deploy:production` assumes the production hostnames are free: it uploads a version, then applies the
Worker's custom-domain routes, which fails while a Pages project still holds a hostname and its DNS record. The kit
does not detach Pages domains or edit DNS for you. Move a live site by hand, in this order. Each hostname move is
a DNS change: get the owner's go-ahead first (Stop and ask in `SKILL.md`). Check the hosting provider's current
docs for each console or API step.

1. **Inventory and save the rollback data.** For every hostname the Pages project serves (apex, `www`, others):
   the Pages custom-domain entry and the DNS record behind it (type, name, target, proxied flag, TTL). Store the
   list with the release notes of this move. Keep the Pages project and its last deployment untouched until the
   end.
2. **Parity before any traffic.** Old URLs answer as before (the 308 rules in the web pack README, \"Moving a static
   site from Cloudflare Pages\"), proven by website tests. `bun run kit gate deploy --strict --platform web --json`
   is green on the commit you will ship.
3. **Deploy the production Workers on workers.dev first.** Use a temporary production config that is never
   committed: the same `env.production` with no routes (`routes: []`) and `workers_dev: true`. Deploy it with the
   production secrets and bindings. The API uses the production database: run its pending migrations the way
   `deploy:production` does (restore point first), or keep the API out of this step.
4. **Smoke the workers.dev URLs**: `bun run smoke production --api <api workers.dev URL> --website <website
   workers.dev URL>`; open the signed-in app's workers.dev URL once. `/healthz` answers product, `production` and
   the release you deployed. Fix and repeat until green; nothing user-facing has moved yet.
5. **Move one hostname at a time** (start with the least visited, e.g. `www`): remove its Pages custom domain and
   the DNS record saved in step 1, then run `bun run deploy:production` from the committed config. It attaches the
   Worker's custom domains, waits for DNS and the certificate, then runs the canary, observation and smoke as in
   any release. Check the hostname: certificate valid, `/healthz` names the Worker's release, the old URLs answer
   as in step 2.
6. **Rollback of one hostname** (step 5 failed or errors rise): remove the Worker's custom domain for it, restore
   the saved Pages custom domain and DNS record, wait until the hostname serves the Pages deployment again
   (certificate included). Record what failed before trying again.
7. **Finish.** All hostnames on Workers and the error rate normal for a full observation window: the committed
   config has `workers_dev: false`; confirm the workers.dev URLs no longer serve after the next release. Keep the
   Pages project for the rollback window you announced, then back it up and delete it (cutover steps in
   `SKILL.md`).
