## Critical flows (sign-in, sign-up, checkout start)

A product with sign-in or payments declares 1-3 flows in `release.smoke` of kit.config and a `release.rollback`
(`kit/core/docs/standards/release-contract.md` rules 9-10). After every release that put something live the flows run
in a headless Chrome; a flow failing twice rolls the release back by itself (outcome `rolled_back`, exit 5).

1. Write the flows: `goto`, `fill` + `value`, `click` (CSS or `text=<label>`), `url` (regex), `text`, `eval`. Hosts
   come from `release.smoke.hosts` (`{app}`), staging hosts from `release.smoke.staging`. A sign-up flow uses
   `{run}` in its address and deletes the account in `cleanup`.
2. Test account secrets live in the release env (`$SMOKE_EMAIL`, `$SMOKE_PASSWORD`), never in kit.config.
3. Turnstile: set `KIT_SMOKE_KEY` in the release env and as a server secret, and pass `smokeKey` to
   `verifyTurnstile`.
4. Rollback: Workers products use `bun kit/core/rollout/release-workers-cli.ts rollback --worker <name>@<dir> ...`;
   others their own restore command (tier A already has one).
5. Prove it: `bun run kit release smoke --json` (production) or `--staging`. Verify: exit 0 and `data.ran` true.

A Worker's deploy inputs come from its import graph (`workerEntries`). Fix a `release-inputs-missing` doctor error by
adding the named package to `workerInputs`.
