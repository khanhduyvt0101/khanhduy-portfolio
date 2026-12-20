# Standard: environments and products that use other products

Applies to every product, pack, deploy script and to `fleet.json`. The single home of these rules: `tracking.md`,
`deploy.md` and `secrets.md` link here. Procedure: skill `kit-environments`. Resolver:
`kit/core/config/src/environment.ts`, reused by cashbook, feedback and the pack scripts; the watch wrappers carry a
byte-identical copy (`kit/core/watch/js/kit/environment.ts`, test-enforced) so the watch package stands alone.

1. There are exactly four environment names, the same in every product: `production`, `preview`, `development`,
   `test`. `preview` is any deployed non-production copy; `development` is a person's or an agent's machine; `test`
   is a test runner. A vendor sandbox or a store test track is an attribute of an environment, never a name.
   Why: free-form labels and variable names multiply across products, and no check can match them.

2. The environment MUST be declared, never inferred from a hostname, an address, a receipt or a data directory.
   JS runtimes read ONE variable, `APP_ENV`; native builds one build setting, `WATCH_ENVIRONMENT`. A missing or
   unknown value is `unknown`: telemetry is off and nothing is ever counted as production.
   Adoption renames older names and never aliases them at run time: `prod`, `live` -> `production`; `staging`,
   `stage`, `previews`, `sandbox` -> `preview`; `dev`, `local` -> `development`; `devtest`, `testing`,
   `automation` -> `test`; `ENVIRONMENT`, `WATCH_ENVIRONMENT` (JS), `SPEND_ENV`, `VITE_ENV`, `NODE_ENV`-as-environment
   and product-prefixed variants -> `APP_ENV`.
   Why: a server that guesses its environment sends test data into production telemetry.
   Check: `bun test kit/core/config/contract.test.ts`.

3. What each system does with the value: telemetry, transactional email and feedback reports leave only from
   `production` (`tracking.md` rule 1; other environments capture them), purchases are live only in `production`
   (rule 5); cost is recorded from EVERY environment under its own tag, and revenue entries carry the tag too (`data-ownership.md`).

4. A deploy, migrate or seed script MUST take its target as an explicit argument and MUST fail without one. No
   script, package script or hosting config may make production the result of a bare command: in a config with
   named environments production is a named environment, and the top level cannot deploy.
   Why: a bare deploy command that defaults to production gets run by accident, often.
   Check: `kit doctor` finding `deploy-no-target`; pack scripts exit non-zero without a target.

5. A non-production environment MUST NOT bind a production data store (database, key-value store, bucket, queue),
   use a production payment mode or hold the telemetry ingest key.
   Why: a staging copy bound to production stores changes real data.
   Check: `kit doctor` findings `env-store-shared` and `watch-key-nonprod` (env files, non-production native
   build setting files, plain variables of a non-production hosting environment).

6. A product that other products use declares ONE production consumer interface in `fleet.json`:
   `provides: { kind: "mcp" | "cli" | "http", entry, identity?, credential }`. `entry` is how a consumer reaches
   production, `identity` what it calls first, `credential` the NAME of a credential scoped to consumers.
   Non-production endpoints of a provider live only in the provider's own repo, never in the catalogue, a shared
   skill or another product's repo. A consumer lists its providers in `uses` and reaches them only through that
   entry. The catalogue is a file an agent reads: there is no lookup command.
   Check: `kit doctor --fleet <fleet.json>` findings `fleet-invalid` (schema, unknown or non-provider `uses`) and
   `foreign-nonprod` (a provider's non-production hostname or credential name in this repo; a heuristic, a warning).

7. Every service MUST answer who it is on its health or whoami response: `product` (fleet id), `env` and `release`.
   A consumer agent MUST read it before real work and stop when `product` or `env` is not what it expects.
   Why: a consumer that is not told which identity to use acts as the wrong one.
   Check: the health tests of the web, service and discord packs.

8. A provider MUST own test identities (accounts, workspaces, sample data) and MUST NOT test with a consumer's
   real identity; a non-production environment refuses identities that production knows.
   Why: provider QA run with a consumer's real accounts posts to them and changes their settings.
   Check: review; the kit ships no code for this.

9. A store build that ships ONE binary to review, a pre-release track and the store is `production` in all three.
   Pre-release traffic is told apart by an event property such as `distribution: testflight | store | internal`,
   never by the environment, and the build never switches its environment from a receipt or an installer source.
   Sandbox or test purchases are not recorded as revenue.
   Why: a second environment for the same binary would need a second build, which the store does not review.
   Check: review; the kit ships no code for this.

10. Before deleting accounts, profiles or cloud resources, list what will go, back up what may be needed later,
    and wait for the owner's go-ahead (`deploy.md` rule 7).
11. Never test on production with real or personal keys: test on `preview`. When production itself must be
    checked, use a dedicated production test account that cannot change real users' data or numbers. Test email
    goes in small numbers to the company mailbox only.
12. `preview` lives on the product's own subdomains (for example `staging.<domain>`, `staging-api.<domain>`),
    not on the host's default domains, and signs in with company test identities. A production session cookie never
    reaches a preview host: the session cookie is host-only on the API host (the web pack default). A product whose
    website needs the session in SSR shares it with `AUTH_COOKIE_DOMAIN` and then runs its previews on another
    registrable domain, not on its own subdomains.
13. Production databases are queried read-only (select only), through one designated path the owner set up
    (a read-only credential or a query tool); never from a development session with a write credential.
    Why (10-13): owner rules; a production check with a personal key and a direct write session each cost a
    clean-up. Check: review; the kit ships no code for these.

Not built: a resolver command that runs a provider with a clean environment, credentials that the server ties to
one environment, a whoami call made by `kit doctor`, a check of env files or native build settings for shared
stores. Old environment names in env files, native build settings and hosting variables are reported by
`kit doctor` (`env-alias`, a warning). Native release scripts ship one production identity and
take an explicit subcommand, not a target argument.
