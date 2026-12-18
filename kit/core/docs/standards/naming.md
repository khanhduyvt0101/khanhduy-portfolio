# Standard: naming

Part of `engineering.md` (section 1); rule numbers here stay for links, and `engineering.md` wins where
the two differ.

Applies to ids, scopes, bundle ids, env vars, branches, units, commits and change ids.

1. The product id MUST equal the fleet id in `fleet.json`: lowercase `[a-z0-9-]+`. It MUST be the only
   identifier for the product in watch, cashbook, the hub, the ledger, schedule entries and branches.
   Why: a product spelled several ways across systems and repos breaks joins between watch, cashbook and the hub.
   Check: `bun run kit fleet status --json` shows one id per product; `.kit/manifest.json` `product.id` equals it.

2. The workspace scope MUST equal the product id (`@<id>/<package>`).
   Why: `docs/ARCHITECTURE.md` section 10: `__SCOPE__` equals the id, so packs and updates can resolve imports.
   Check: `rg '"name": *"@' packages/*/package.json` shows only `@<id>/`.

3. Bundle and application ids MUST be built from the one prefix in `kit.company.ts` (`__BUNDLE_PREFIX__`).
   Why: several bundle prefix families make ids, signing and store records hard to match.
   Check: `rg -n 'PRODUCT_BUNDLE_IDENTIFIER|applicationId'` shows only the configured prefix.

4. Env var names MUST be `UPPER_SNAKE`. Kit services use fixed names that are identical in every product, for
   example `WATCH_KEY`, `CASHBOOK_URL`, `APP_ENV` (`environments.md`). A product MUST NOT rename or alias them.
   Transitional: cashbook still reads the older `SPEND_URL`, `SPEND_CLIENT`, `SPEND_SECRET` (new names win) until
   every host is renamed; new code and configs use `CASHBOOK_*` only.
   Why: fixed names let one init serve every product instead of a wrapper variant per repo.
   Check: `rg -n '"name"' .kit/packs/*/pack.json` lists the `wire.env` names; the code reads the same names.
   Doctor does not check that a variable or secret is set.

5. The default branch MUST be `main`.
   Why: a different default branch breaks scripts and hooks that assume `main`.
   Check: `git symbolic-ref refs/remotes/origin/HEAD` ends in `/main`.

6. Autopilot branches MUST be `ap/<job>/<run_id>`.
   Why: ad-hoc branch names give one cold build cache per branch and leave worktrees nobody can identify.
   Check: `git branch -r | rg 'ap/'` matches `ap/<job>/<ULID>` only.

7. Autopilot schedule entries MUST be taken from the runner's `schedule` output, one per job, never typed by
   hand.
   Why: hand-typed entries drift from the job registry: jobs with no timer, timers with no job.
   Check: the entries the agent host's scheduler holds equal `bun run autopilot schedule`.

8. A commit or change request that fixes a watch issue MUST carry the trailer `Fixes: <ISSUE-ID>`.
   Why: issue state written by many scripts conflicts; the trailer is the only signal the runner
   needs to own the transitions.
   Check: `git log --format=%B -1 | rg '^Fixes: '` on bugfix job commits.

9. New change ids MUST be `<version>-<topic-slug>` (for example `0.2.0-flush-check-ins`), unique and
   identical to the filename stem under `notes/`. Keep existing numeric ids unchanged.
   Why: branches add separate files; product manifests track `applied` and `skipped` by the stable id.
   Check: `bun run kit update --plan --json` lists changes by id; `bun test ./test` validates shipped notes.

10. Gate names MUST be `gate:fast`, `gate:full`, `gate:deploy`, `gate:extended`; job kinds use the kit's names (`bugfix`,
    `feature`, `release`, `blog`, ...).
    Why: the same job kind under different names (`bugs` / `bugfix`) splits reports and config.
    Check: doctor findings `config-invalid` and `autopilot-job` (unknown kind).

11. Every merge to the kit's `main` MUST get the next version tag `<kit.json name>@x.y.z`, cut right after the
    merge by `bun run tag -- --sha <merge commit> --push` (the merge tool runs it): `x.y` is `kit.json` `version`'s
    line, `z` one past the line's newest tag (`kit.json` holds `x.y.0`); the forge creates the tag with a release
    page holding its changelog (notes and commits since the previous tag). Never a tag off `main`, never a moved
    tag, never a tag behind the newest one. A new minor (a breaking change while 0.x) is one change that sets `kit.json` to
    `x.(y+1).0`; its notes are `notes/x.(y+1).0-<slug>.json`; patch tags keep adding `notes/x.y.0-<slug>.json`.
    Why: every main commit passed the full gate (merges require it), so a tag per merge gives editions and outside
    users a semver version and a changelog for each change without waiting for a release train.
    Check: `git tag -l '<name>@*' --contains <merge>`; `kit update` installs a patch tag of the line (it reads the
    line's notes by commit).
