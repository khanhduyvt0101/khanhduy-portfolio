# Standard: command-line tools

Applies to every CLI we write (the `kit` CLI, one client per company service, one CLI per product, host tools) and
to every third-party CLI our code or agents call. Mandatory for NEW and PORTED commands. A legacy tool keeps its
output and exit meanings until its port PR, and that PR updates every caller (units, wrappers, jobs) in the same
change; there is no mass port. How-to: skills `kit-cli` (our CLIs) and `kit-vendor-cli` (third-party CLIs).
Shared code: `core/cli-kit` (README).

## Our CLIs

1. A new internal CLI MUST be TypeScript on Bun with zero runtime dependencies, built on `core/cli-kit` (envelope,
   spec-driven arguments, schema helper). No CLI framework, no plugin system, no `bun build --compile`.
   Why: one language and one small library keep 100 apps' tools readable by any agent.
   Check: review; an entry file imports only `node:*`, `bun`, the repo and `kit/core/*`.

2. New commands MUST read `<binary> <noun> <verb> [args] [--flags]`. A binary is `kit`, one client per company
   service, or one CLI per product named by its fleet id. Prefix families (`<id>-*` scripts) get no new member and
   fold into `<id> <noun> <verb>` when touched. Shipped spellings and names called by units stay.
   Why: a third spelling of the same action is what agents guess wrong.
   Check: review.

3. A command MUST exist only for deterministic, repeated work. Judgment work is a paragraph in a skill.
   Why: a command per judgment call freezes a guess into code.
   Check: review.

4. A single-result `--json` MUST print exactly one envelope `{status, reason, data, next}` on stdout, on failure
   too (`schemas/cli-output.schema.json`, unchanged). Extensions live inside `data`: `data.code` (kebab-case id on
   every error or skip), `data.items[]` for lists, `data.plan[]` (`{action, target}`) for `--dry-run` and exit 4,
   `data.state` + `data.id` for async work, `data.retryAfterS` with exit 75. Streams and follow modes use `--jsonl`
   (records only, no envelope). stdout carries the result only; progress goes to stderr; no colour, spinner or pager
   off a TTY or with `NO_COLOR`; times are ISO-8601 UTC, durations seconds.
   Why: agents parse one shape; a second envelope is a second parser in every caller.
   Check: `assertCliContract()` (`core/cli-kit`).

5. New and ported commands MUST use the exit table below. 75 means not done, nothing changed, safe to retry later;
   accepted, queued or started async work is exit 0 with `data.state` and an id, never 75. Exec-style commands
   (a secrets runner, a cron wrapper, a guard's passthrough) return the child's code unchanged.
   Why: a retry after a "75 = queued" duplicates writes.
   Check: `<cli> schema --json` `exitCodes` equals the table (`kit`: `test/cli-contract.test.ts`).

6. An error MUST be `status: error` with a one-sentence redacted `reason`, a `data.code` and, when one is known, a
   safe runnable command in `next`. Unknown or malformed flags and values (`--yes=false`, a value option followed by
   a flag) are exit 1 with `next` naming `<cli> schema --json`, never a guess. No stack trace unless internal.
   Why: an agent fixes the call from `reason` and `next`, not from a trace.
   Check: `assertCliContract()` passes an unknown flag to every command.

7. A CLI MUST NOT prompt when `--json` or `--yes` is given or stdin is not a TTY. It never opens a browser or starts
   an interactive login. Stdin payloads only where documented (`-` argument); an implicit stdin reader refuses a TTY.
   Why: a prompt in an unattended job hangs until its time limit.
   Check: `assertCliContract()` runs with stdin open and unwritten under a timeout.

8. `--dry-run` MUST make zero local or remote changes, list the changes in `data.plan[]` and exit 0. A command that
   cannot honour it rejects the flag before any side effect (exit 1).
   Why: a preview that writes is worse than none.
   Check: `assertCliContract()` hashes a scratch directory; each remote-mutating command has one test that its
   client stub got zero mutating calls.

9. Anything that deletes, touches production, spends money or publishes MUST stop at exit 4 with `data.plan` and
   `next: ["<same command> --yes"]`. There are no plan files or plan ids. Existing apply modes stay
   (`kit update --plan | --apply-pristine`; `kit update` keeps exit 3 for `touches.*`, frozen for buyer editions).
   Why: consent is visible in the command line an agent ran.
   Check: one test per destructive command: without `--yes`, exit 4 and no write.

10. State-setting commands MUST be idempotent: the same arguments twice give exit 0, no second change and a reason
    saying "already ...". Sends, releases and rotations return an operation id and check the prior outcome before
    any replay. A held lock is exit 75, not an unbounded wait. Every network call and subprocess wait has a
    timeout; a command that can run longer than 60 s says so in its help.
    Why: agents re-run commands after a lost turn.
    Check: a behaviour test per such command.

11. Credentials come from the environment already set (service unit environment file, the secrets runner), then
    the company secrets tool by name; else private stdin, a 0600 file, or the edition's keychain store. A secret is
    never in argv, a URL, a log or a diagnostic. A missing credential is exit 2 with `next` naming how to set it.
    Config precedence: flag > environment (`<TOOL>_<SETTING>`) > `kit.config.ts` > `/etc/kit/<id>/` > default.
    Why: argv and URLs are visible to every process and kept in job history (`secrets.md` 2).
    Check: review; the argv probe of the security job.

12. A new tool MUST NOT write its own log file: stderr goes to the journal; `KIT_DEBUG=1` adds detail on stderr.
    `--version` prints `<name> <repo>@<sha12>`; internal CLIs have no semver and no self-update. An update is a new
    release directory or a changed Kit pin; rollback is the previous release directory.
    Why: one place to read, one way to roll back.
    Check: review.

13. Every PATH entry MUST resolve under `/opt` or `/usr`, never into a git checkout or agent work directory, and no
    `*.prev*` or `*.bak*` copy sits on PATH.
    Why: a checkout on PATH runs whatever branch an agent left there.
    Check: `kit doctor` findings `path-into-checkout`, `path-backup-copy` (Linux and macOS hosts).

14. `kit` and every ported CLI MUST have `--help` and `<cli> schema --json` from the same spec. The schema is the
    only catalogue; skills name commands and never copy flag tables.
    Every host tool (each installed command of `host/host-tools`) answers `--help`: exit 0, usage on stdout, nothing
    run. Every host tool and every service installer, called with no subcommand or with an unknown argument, prints
    its usage and exits 2 and changes nothing: no default action. A mutating verb is always named (`install`, `run`,
    `tick`, `serve`, `--apply`), also in units and timers, and a fleet-wide one also needs `--yes`
    (`buildq-ship`). A tool fed on stdin (a message, a text to check) treats empty input as no argument.
    Why: a hallucinated flag is the most common agent CLI error.
    Check: the skill validator in `kit check` confirms each `kit <cmd> --flag` in a skill exists in the schema;
    `host/host-tools/host-tools.test.ts` runs `--help` on every installed tool; `test/host-tools-no-args.test.ts` runs
    every executable under `host/host-tools`, `services` and `host/templates/platform/infra` with no argument and with
    an unknown flag in a bubblewrap sandbox (read-only file system, no network, no systemd or Docker socket, logging
    stand-ins for systemctl, docker, nft, useradd, git, curl, ...) and fails on any exit but 2, any stand-in call or
    any write. It also fails when a Kit unit (`*.service`, `*.plist`) runs one of these tools with no argument.

15. Size: files under 500 lines, a wrapper at most 150 lines, zero runtime dependencies. A Python or Bash tool is
    ported to TS when touched for more than a small fix; Bash stays for exec shims, launchers and steps that run
    before Bun exists. Scripts carry a `.ts`, `.sh` or `.py` extension in their repo.
    Why: one language to read; no new Python (`engineering.md`).
    Check: `kit doctor` `file-too-long`; review.

### Exit codes (new and ported commands)

| Code | Name | Meaning | Agent reaction |
|---|---|---|---|
| 0 | ok | done; or `action_required` the agent can continue; or async accepted (`data.state`, `data.id`) | follow `next`; poll the id |
| 1 | error | internal error, wrong usage, bad config, impossible request | fix the call; do not retry unchanged |
| 2 | auth | credential missing, expired or refused | set it as `next` says |
| 3 | human | only a person can do it (GUI, payment, store review) | stop and report |
| 4 | confirm | destructive, prod or money change; plan in `data.plan` | re-run with `--yes` if in mandate |
| 5 | checks | the thing checked is red (gate, drift, findings) | fix the findings in `data` |
| 10-14 | licence | edition only: no key / invalid / other order / unreachable / untrusted | - |
| 75 | skip | not done, nothing changed, safe to retry; never an alert | retry after `data.retryAfterS` |

Codes 124, 126, 127, 128+N and 255 come only from a child or the shell. Codes 6-9, 15-74 and 76-123 MUST NOT
appear in new code. Until a tool's port, callers keep today's handling of its codes.

## Third-party CLIs

16. Every third-party tool MUST have exactly one pin home: host binaries in the gates module's
    `src/security/tools.json` (version + sha256 per `os_arch`, from the project's own checksum file); repo tools as
    devDependencies through the Bun catalog (the product root `package.json` `catalog` holds the one version;
    `kit add platform` writes `"wrangler": "catalog:"` into the pack's package and adds a missing name); OS and native
    toolchains through the OS; container images as `tag@sha256:<digest>` (Dockerfile `ARG …IMAGE=` defaults
    included). A version is raised only to a release at least 14 days old; a checksum mismatch installs nothing.
    Why: one pin per tool is how two hosts run the same binary.
    Check: `bun kit/core/gates/src/security/tools.ts check` on each host; a `tools.json` change whose `version` moved
    but whose `sha256` did not fails the test; doctor flags compose images without a digest and `catalog-drift`
    (biome, typescript, wrangler); the kit's tests refuse a floating image tag in its templates and services.

17. Upgrades come from the self-hosted dependency bot (no automerge): its shared preset carries a regex manager on
    `tools.json` (GitHub releases and Node.js, 14 days) that raises `version` only; the gate then fails until the
    sha rewrite `bun kit/core/gates/src/security/tools.ts pin <name> <version>` (`host/gates/` in a kit checkout)
    is committed on the same PR. Images get digest pins from the same bot.
    Why: a person or agent never types a checksum.
    Check: the PR gate (rule 16).

18. By default there is no wrapper. A wrapper is allowed only for credential injection, a spend check before a paid
    call, or a policy the vendor cannot enforce; its header names the reason. It execs the real binary by pinned
    absolute path (overridable with `<NAME>_REAL` for tests), passes every unguarded command through untouched, and
    never reshapes output, adds flags, retries or renames commands. A refused action is exit 1 (policy) or 75
    (spend) with a `<name>-guard:` line on stderr; a guard that cannot decide returns 75 for spend and exit 1
    `data.code: guard-unavailable` for policy (never a silent skip).
    Why: a broken merge guard must block visibly, and money fails closed.
    Check: a stub-binary test covers passthrough, refusal and guard-unavailable.

19. Credentials reach a vendor CLI only as process environment from the secrets tool. No vendor login state on
    hosts; a key file only when the vendor accepts nothing else, 0600 under `/etc/kit/<id>/`. The default key is
    restricted or read-only; live-write and publish keys have separate secret names. Unattended updates and
    telemetry of each tool are switched off through the tool's own documented setting.
    Why: login files are shared, long-lived and invisible to rotation.
    Check: skill `kit-vendor-cli` lists the switch per tool; doctor reports vendor login files once migrated.

20. Code MUST read only a vendor's machine format (JSON, ND-JSON), by named field, checking required fields before
    acting. Human text is never parsed; if there is no machine format, call the REST API. Retries belong to the
    caller: at most 3 tries with backoff for idempotent calls, honouring `Retry-After`, then exit 75 with
    `data.retryAfterS`. An uncertain write is investigated, not retried.
    Why: vendor text changes without notice; a retried write can charge twice.
    Check: review; an adapter test with a 429 stub expects exit 75.

21. Use the vendor CLI when it does local work the API does not (build, bundle, sign, upload); use REST with plain
    `fetch` for reads and writes, idempotency keys, pagination, rate-limit headers and anything inside a service.
    Money paths, store APIs and the forge from code are REST (the forge through `kit forge`). A new automated store
    publish goes through a `channels[]` adapter under `kit release`.
    Why: REST carries idempotency and rate-limit facts a CLI hides.
    Check: review.
