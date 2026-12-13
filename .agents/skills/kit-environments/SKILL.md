---
name: kit-environments
description: Use when setting up envs or using another product.
---

# kit-environments

Use when you create a product's environments, make one product use another, expose a product to other products,
or migrate an adopted repo's environment names. The rules are stated once in
`kit/core/docs/standards/environments.md`; this is the procedure. For any external tool a step needs (hosting,
payments, stores, secrets), check that tool's current official docs or `--help` first.

## Rules

- Four names only: `production`, `preview`, `development`, `test`. Declared, never inferred. Old names are
  renamed, never aliased (`kit doctor` finding `env-alias`).
- One variable per runtime: `APP_ENV` (JS), the build setting `WATCH_ENVIRONMENT` (native).
- No script or config deploys to production by default. No non-production environment touches production data.
- Telemetry, email, feedback reports and purchases are real only in `production`; cost is recorded everywhere.
- A store build that ships one binary (pre-release track and store) is `production` with a `distribution`
  event property, never a second environment (standard, rule 9).
- You never add an environment check to product code: the wrappers decide (`kit-tracking`, cashbook README).
- Stop and ask the user before creating paid resources, changing DNS, or touching a production store or secret.

## A. Set up the environments of a new product

1. List what the product needs per environment: data stores, payment mode, mail, third-party keys, hostnames.
   Every row needs a `production` and a `preview` value that differ. A shared row is a finding: fix it or
   write the reason in `.kit/customizations.md`.
2. Create the non-production resources first (its own database or store, the vendor's sandbox or test mode).
   Preview never gets a production store id, a live payment mode or the telemetry ingest key.
3. Hosting config: name the environments `production` and `preview`. Leave nothing deployable outside a named
   environment. The web pack ships this shape: copy it rather than inventing one.
4. Set `APP_ENV` in each environment's config. Local run scripts set `development`; test setup sets `test`.
5. Deploy scripts: the target is the first argument and there is no default. Package scripts carry the target in
   their name and pass it on (`deploy:production`). Migrate and seed scripts follow the same rule.
6. Health or whoami response of every service: `product` (fleet id), `env`, `release`.
7. Cost: wire cashbook in every environment with that environment's own client credential; in production a
   missing credential stops the process (`kit/core/cashbook/README.md`).
8. Check: `bun run kit doctor --json` has no `deploy-no-target`, `env-store-shared` or `watch-key-nonprod`
   finding; the deploy script exits non-zero without a target; the health test asserts the identity.

## B. Use another product (you are the consumer)

1. Read the provider's entry in the platform `fleet.json` (`products[].provides`). It is a small JSON file: read it,
   there is no lookup command. No `provides` entry means the product is not offered to others yet: stop and ask.
2. Add the provider's id to your product's `uses` in `fleet.json` (a change in the platform repo).
3. Reach the provider only through `provides.entry`, with the credential named in `provides.credential`
   (stored in your product's secrets flow, `kit/core/docs/standards/secrets.md`). Never copy a command, a
   hostname or a variable from the provider's own repo or dev docs: those describe its non-production side.
4. Before real work, call `provides.identity` (or the provider's health response) and read `product`, `env` and
   `release`. Continue only when `product` is the provider's id and `env` is `production`. Anything else: stop
   and report; do not retry with another endpoint.
5. Never set a variable that redirects the provider (its server, environment or data-directory overrides), and
   never use the provider's non-production side for your product's real work or its marketing material.
6. A problem with the provider is the provider's issue: report it to its issue owner; do not patch around it
   in your repo.
7. Check: `bun run kit doctor --fleet <platform-repo>/fleet.json --json` has no `fleet-invalid` or `foreign-nonprod`
   finding.

## C. Offer your product to others (you are the provider)

1. Decide the ONE production interface: its `kind` (`mcp`, `cli` or `http`), the `entry`, the `identity` call and
   the name of a credential issued per consumer. Add it as `provides` to your product in `fleet.json`.
2. Keep every non-production endpoint, build and override in your own repo only. Name your own dev commands so
   they cannot be read as the consumer command.
3. Create test identities (accounts, workspaces, sample data) and use only those in your tests and QA. Make the
   non-production environment refuse the identities production knows.
4. Reject a consumer credential outside production and a non-production credential in production, when the
   service can tell them apart.

## D. Migrate an adopted repo's names

One change request per item, deployed before the next, each ending with `Rollback: <exact action>`.

1. Inventory: `rg -n -i 'staging|sandbox|devtest|\bprod\b|APP_ENV|NODE_ENV|ENVIRONMENT|_ENV\b'` over config, scripts
   and source, and list the environments of the hosting config. Write the mapping table (old name -> one of the
   four) in the plan; the alias list is in the standard, rule 2.
2. Rename values first, then the variable: make the code read `APP_ENV` through the kit resolver, set `APP_ENV`
   in every environment, deploy, then remove the old variable. A value the resolver does not know is `unknown`:
   telemetry is off and cost is tagged `unknown`, so a half-migrated config is visible, not mislabelled.
3. Move production into a named environment of the hosting config and leave the top level undeployable. Renaming
   a hosting environment can create a new deployed copy with empty secrets and bindings: check the tool's docs,
   keep the deployed production name unchanged, and ask the user before the switch.
4. Give every non-production environment its own stores (a data migration or an empty store: ask the user).
5. Make deploy, migrate and seed scripts require the target; update prompts and docs that call them.
6. Secrets: rename namespaces to the four names and move any non-production credential out of a production
   namespace. Names only, never values; a human does the secrets step (exit 3).
7. Check after each step: `bun run kit doctor --json` (no `env-alias` finding once done); the gates stay
   green; the health response shows the new `env`.

## Stop and ask

- A step creates a paid resource, changes DNS, renames a deployed environment or touches production data.
- A provider has no `provides` entry, or its identity answer is not `production`.
- A shared store cannot be split without moving data.
