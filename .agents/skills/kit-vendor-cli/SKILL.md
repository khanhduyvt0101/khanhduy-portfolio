---
name: kit-vendor-cli
description: Use when code or an agent calls a third-party CLI. Pin it, env creds, JSON only.
---

# kit-vendor-cli

Use a vendor's CLI (or its REST API) safely from code, jobs and agents. Rules: `kit/core/docs/standards/cli.md`
16-21 (`docs/standards/cli.md` in a kit checkout). Flags and subcommands change between versions: check the pinned
version's own `--help` or docs before you rely on one; this skill names what to look for, not the flags.

## When

- Adding a host binary, a repo dev tool or a container image a job calls.
- Writing code that runs a vendor CLI or parses its output.
- Deciding between the vendor CLI and its REST API.
- A wrapper (credential, spend or policy guard) is proposed.

## Steps

1. Choose CLI or REST. CLI only for local work the API cannot do (build, bundle, sign, upload); everything else is
   `fetch` against the REST API (idempotency keys, pagination, rate-limit headers). Money paths, store APIs and the
   forge from code are REST; the forge through `kit forge`. Verify: the PR says which and why in one line.
2. Pin it in its one home: host binary in the gates module's `src/security/tools.json` (`bun
   kit/core/gates/src/security/tools.ts pin <name> <version>`, a release at least 14 days old; `host/gates/` in a kit
   checkout), repo tool as a devDependency through the Bun catalog, image as `tag@sha256:<digest>`, OS toolchain from
   the OS. Verify: the kit's `tools-pin` test passes; no `:latest` image.
3. Credentials as process environment from the secrets tool, read-only or restricted key by default, live-write
   and publish keys under separate names. No vendor login state on hosts; a key file only when the vendor accepts
   nothing else (0600, `/etc/kit/<id>/`). Verify: `ps` of a running call shows no key; no login file was created.
4. Switch off the tool's update checks and telemetry with its own documented setting (environment variable or
   config key), set in the unit or job environment. Record the switch in the table below once verified in the
   pinned version's docs. Verify: a run makes no update request (`--help` or the docs say how to see it).
5. Read only its machine format (JSON, ND-JSON or an output file the tool documents), by field name, and check the
   required fields before acting. If it has none, use REST. Verify: no regex or column split over human text.
6. Retries in the caller: at most 3 tries with backoff for idempotent calls, honouring `Retry-After`; then exit 75
   with `data.retryAfterS`. An uncertain write (timeout after send) is looked up, never re-sent.
   Verify: an adapter test with a 429 stub expects 75.
7. A wrapper only for credential injection, a spend check or a vendor-blind policy (cli.md 18): pinned absolute
   path (`<NAME>_REAL` override for tests), plain passthrough otherwise, header names its reason, at most 150 lines.
   Verify: a stub-binary test covers passthrough, refusal, guard-unavailable.

## Known switches (verified per pinned version; add a row when you verify one)

| Tool | Update / telemetry off | Machine output |
|---|---|---|
| Apify CLI | `APIFY_CLI_DISABLE_TELEMETRY=1` | its JSON output option |
| flyctl | `FLY_NO_UPDATE_CHECK=1` | its JSON output option |
| Wrangler | - | `WRANGLER_OUTPUT_FILE_PATH` ND-JSON file |
| GitHub CLI | - | its JSON fields option |
| gcloud | - | its JSON format option |
| restic | - | its JSON option |
| Stripe CLI | not verified | REST for money paths |

## Failure modes

- A second pin home (a global install by hand next to the pinned one): two versions drift; remove one after the
  other is verified.
- A wrapper that retries or reshapes output: callers get double writes and a second format.
- A policy guard that exits 75 when it cannot decide: merges stop silently. Policy guards fail with exit 1.
- Grepping a deploy tool's human text for an id: breaks on the vendor's next wording change.
