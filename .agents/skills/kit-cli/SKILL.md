---
name: kit-cli
description: Use when writing or porting a CLI or host tool. One envelope, one exit table, cli-kit.
---

# kit-cli

Build or port a command-line tool the way every agent expects to call it. Rules: `kit/core/docs/standards/cli.md`
(`docs/standards/cli.md` in a kit checkout); this skill says how. Shared code: `kit/core/cli-kit` (README).

## When

- A new product CLI (`<product> <noun> <verb>`), service client or host tool.
- A legacy Python or Bash tool is touched for more than a small fix (port it).
- A command misbehaves for agents: prompts, prints text before JSON, returns an odd exit code, ignores `--dry-run`.

Not for: one-off judgment work (write a skill paragraph), third-party CLIs (skill `kit-vendor-cli`).

## Steps

1. Decide it is a command at all: deterministic, repeated, cheaper than an agent doing it (cli.md 3). Else stop and
   write the skill step instead. Verify: you can name the callers (units, jobs, other tools).
2. Name it `<binary> <noun> <verb>` on an existing binary (the product CLI by fleet id, or the service's client).
   Verbs from: `list show add rm set check status plan apply install uninstall run push publish rollback`.
   Verify: no new `<id>-*` script name.
3. Write the spec (`CliSpec`: name, commands with usage, summary, options; `STANDARD_OPTIONS`) and parse with
   `parseArgs` from cli-kit. Every handler returns one `Result` (`ok`, `actionRequired`, `fail`, `skip`).
   Verify: `<cli> schema --json` prints the catalogue with `exitCodes` from `EXIT_TABLE`.
4. Pick exits from the table only: 0 ok (async accepted = 0 + `data.state` + `data.id`), 1 usage/internal, 2 auth,
   3 human, 4 needs `--yes` (with `data.plan`), 5 checks red, 75 nothing done and safe to retry (`data.retryAfterS`).
   Verify: grep the tool for `process.exit(`: only `result.code`.
5. Side effects: `--dry-run` returns `data.plan[]` and exit 0 before any write; deletes, prod, money and publishing
   stop at exit 4 until `--yes`; setters are idempotent ("already ..."); sends, releases and rotations keep an
   operation id and check it before a replay; locks give 75, never wait forever; every network call has a timeout.
   Verify: a behaviour test per destructive command (no `--yes`: exit 4, no write).
6. Credentials from the environment (unit env file or the secrets runner), else the secrets tool by name; never argv,
   URL or logs. Missing: exit 2 with `next` naming how to set it.
   Verify: the process list of a running call shows no secret.
7. Add the contract test (cli-kit README): `assertCliContract(spawnRunner([...]), { dryRun: [...] })`.
   Verify: it passes, and it fails when you comment out the dry-run guard once.
8. Porting a legacy tool: keep the invoked name; list its callers (`rg` in units, jobs, wrappers, the product repo)
   and update each in the same PR when an exit code or output shape changes; keep `SuccessExitStatus=` lines and
   queue markers correct. Verify: the PR names every caller it grepped.

## Failure modes

- Text before the JSON object (a progress line on stdout): move it to stderr.
- `--yes=false` read as yes, or `--name --dry-run` swallowing the flag: use cli-kit `parseArgs`, never hand-parse.
- Exit 75 after a queued or partly done write: the caller retries and duplicates it. Queued is 0 + id.
- A prompt or browser login in an unattended run: the job hangs until its time limit. Refuse without a TTY.
- A flag named in a skill that the schema does not have: `kit check` (skill validator) fails for `kit` commands.
