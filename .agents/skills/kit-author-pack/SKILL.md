---
name: kit-author-pack
description: Use when writing a new platform pack. Contract, tests.
---

# kit-author-pack

Write a new platform pack in the upstream kit repo: a new platform (example: `windows`) or another stack.

## Rules

- Work in the upstream kit repo on a branch. Paths here have no `kit/` prefix; the CLI is
  `bun host/cli/src/main.ts`. Pass `--json`, follow `next`.
- The contract is `docs/ARCHITECTURE.md` section 10 and `schemas/pack.schema.json` (fields, step shape, host
  capabilities, template tokens). If the pack needs a field that is not there, change the contract and schema
  in the same change.
- Stack: a pack for another stack (another hosting, auth, payment or email provider, another framework) is
  welcome. Each pack is verified only on the stack it ships; say which one in its `README.md`. Kit core must
  not gain a dependency on a vendor (`docs/STACK.md`).
- Exit `5`: max 2 fix rounds. Exit `2` / `3` / `4`: one human checklist, present once, stop.
- No product names, real ids, domains, keys or hostnames in templates. Use the tokens.
- Hand-written files under 500 lines. `AGENTS.md` of the pack under 2 kB, `README.md` at most 80 lines.
- Before writing a script that calls an external tool, check that tool's current official docs or `--help`.

## Layout

```
packs/<id>/
  pack.json            the contract
  template/<key>/      one directory per package key, installed to packages.<key>.default
  AGENTS.md            short agent notes, copied into the installed package
  README.md            for humans, stays in the kit
```

## Steps

1. Read one existing pack end to end as the reference: `packs/web/pack.json` and its `template/`.
2. Create `packs/<id>/pack.json`:
   - `id`, `version` (kit version from `kit.json`), `title`.
   - `packages`: `{ "<key>": { "default": "packages/<name>", "role": "<one line: what it owns>" } }`.
   - `requires.modules`: core modules the template imports (for example `watch/<runtime>`, `cashbook`,
     `feedback`, `gates`, `config`). If the runtime has no watch SDK yet, add that module under `core/`
     first, with a `contract.test.*` and a `README.md`.
   - `detect.files` (plus `detect.contains` when packs share the marker file): what identifies this platform
     in an existing repo for `kit adopt`. Must not match other packs.
   - `gates.fast|full|deploy|extended`: steps `{ id, run, cwd, inputs?, host? }`. Use `{key}` for package paths.
     Give every cacheable step `inputs` globs. Set `host` on steps that need a capability, the weakest that
     works. `run` goes through `sh` on POSIX and `cmd` on Windows: plain commands, no shell-specific syntax.
   - `wire.env`: `{ name, kind: "secret"|"var", required, package }` for every env name the template reads.
     `wire.checks`: contract tests that prove wiring.
   - `extends`: a layer `packs/layers/<layer>` when the template would copy its files (`bun-service`: Bun
     process; `swift-app`: Apple app). Keep only the pack's own files in `template/`; a file the pack also has wins.
     A file a second pack needs moves into a layer (the test allows no byte-identical file twice under `packs/`).
   - `requires.packs`: `<pack>:<key>` the pack builds on (a thin client on `web:server`).
   - `channels`: one per store or host, `{ id, adapter, artifact, money, credentials[{ env, kind, expiresDays }] }`;
     `adapter` is a dir under `packs/channels/` whose `adapter.json` declares the rollback class. A store with a
     UI-only publish uses `manual` with `checklist` and `human` ids. Build a new adapter only for a real pilot app.
   - `human`: `{ id, title, url?, verify? }` for each thing only a person can do (accounts, signing
     certificates, store registration). Give a `verify` command that exits 0 when done wherever one exists.
   - `autopilot.jobs`: job kinds that make sense for the platform (for example `bugfix`, `release`).
3. Write `template/<key>/`: the smallest app that builds, starts, reports one error and one event to
   watch, shows the feedback entry point and makes one guarded call if it has paid calls. Use the one-line
   kit init from the module README; do not write a wrapper. Tokens also work in file and directory names.
   npm packages in the template: `bun scripts/seed-lock.ts <id>` writes `packs/<id>/seed.lock` (a new product's
   first install from known-good versions); rerun it after any template dependency change.
4. Put the tests into the gates as `docs/standards/gates.md` and `docs/standards/testing.md` define them:
   - `full` holds exactly one smoke test (app launches, main screen or health). `deploy` holds no tests.
   - Build once: one step produces the artifact; test steps never rebuild.
   - No retries inside steps to hide flaky tests. One line of output on success.
5. Write `packs/<id>/AGENTS.md`: scripts (build, test, run), where things live, the 3 to 6 hard rules
   of the platform. No rules that already live in the managed block.
6. Write `packs/<id>/README.md`: what the pack gives, the stack it is verified on, machine needs, human
   items, release and update.
7. Nothing to register: the kit finds every `packs/<id>/pack.json` on disk; `kit.json` `packs` only ranks the
   first packs (the rest sort by id). Do not append to it, and add doc table rows in id order, not at the end:
   pack PRs that all edit the same line conflict with each other in the merge train.
8. Add `notes/<version>-<slug>.json` (see `kit-contribute`):
   `"class": "platform"`, `"platforms": ["<id>"]`, `"optIn": true`, plus `id`, `title`, `modules`,
   `intent`, `why`, `verify`, `risk`, `touches`. Existing products must not receive the pack unasked.
9. Validate in a new empty scratch directory (never inside a real product):
   - `bun <kit-repo>/host/cli/src/main.ts init product --id pack-check --dir <scratch>/pack-check --platforms none --json`
   - in it: `bun run kit add platform <id> --dry-run --json`, review paths, then without `--dry-run`
   - `rg -n '__[A-Z_]+__' packages` prints nothing (all tokens replaced)
   - `bun run kit gate fast --json` and `bun run kit gate full --json` exit 0 on a machine with the needed
     capability; elsewhere (`KIT_HOST_CAPS` without it) the steps are skipped, not failed
   - `bun run kit doctor --json` has no error finding; a second `gate full` reports every step as `hit`
   (`packs/web/verify.ts` is an example of this check as a script.)
10. `bun test test/` passes (it validates `pack.json` too). Open the change request with the validation output.

## Stop and ask

- The platform needs a core change (new SDK runtime, new host capability, new fleet platform type) that
  is not in the contract: propose the contract change first and wait for approval.
- No machine with the required capability is available to run `gate full`: report; do not merge unvalidated.
- Validation needs a paid account, a signing identity, a store registration or a secret nobody provided.
- `detect` also matches an existing pack's template, or a check stays red after 2 fix rounds.

## Done when

- Steps 9 and 10 pass on a capable machine.
- `loadKit` lists the pack (found on disk) and the release note has `class: platform`, `optIn: true`.
- `AGENTS.md` < 2 kB, `README.md` names the verified stack, every cacheable gate step has `inputs`.
