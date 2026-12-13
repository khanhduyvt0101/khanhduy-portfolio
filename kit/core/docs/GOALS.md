# Goals

The kit exists for eight goals. Each has consequences that can be checked in this repo. A change that serves
none of them does not belong in the kit.

1. **Agents spend few tokens.**
   - Size caps: root `AGENTS.md` 4 kB, package `AGENTS.md` 2 kB, job prompt 6 kB, module README 80 lines, skill
     120 lines, hand-written source file 500 lines (`standards/agents-context.md`; `kit doctor` reports them).
   - `kit/core/` is outside the search path; gates print one line per step and only the failing step's output.
   - No agent session stays open while something external is processing; pristine core files update by script.
2. **Patterns produce few bugs.**
   - One implementation per shared concern, in `core/<module>`, each with a contract test.
   - One owner per kind of data and one id per product (`standards/data-ownership.md`). Agents write no metrics.
   - Tests go where bugs cost: essential flows, money or data-loss code, bugs that came back (`standards/testing.md`).
3. **Easy to maintain.** Every rule has one home (a standard); skills and prompts link to it. Everything that
   runs, on a server too, is source in git. Every product has the same layout and the same four gate names.
4. **Easy to update.** A release is a git tag plus `releases/<version>/notes/` with the intent of each
   change. Untouched core files are replaced by script; edited ones get `ours`/`base`/`theirs`. Deviations are
   written in `.kit/customizations.md`, so a change note for a swapped layer is skipped or adapted.
5. **Easy to scale.** One repo per product, one platform repo with `fleet.json`, `kit fleet` for the same action
   everywhere. A platform is a pack. A machine states its capabilities; a step names the weakest one it needs.
6. **Not over-engineered.** A command exists only for deterministic, repeated work that is cheaper than an agent
   doing it by hand, and every command is optional. No hosted CI, no hosted service, no package registry. No
   layer of the stack is mandatory (`STACK.md`): Hermes Agent is the one documented agent host, reached through a
   generic command seam. No lint step in any gate.
7. **Stable in production.** Four gate tiers: `fast` under 30 s, `full` before a merge, `deploy` reuses `full`,
   `extended` nightly (`standards/gates.md`). Releases are protected by gradual rollout, automatic rollback and
   a health-gated switch; a database change has a restore point (`standards/deploy.md`).
8. **Cheap to run.** The default stack's prices are listed with dated sources (`STACK.md`). Every paid call
   goes through the cashbook guard. Everything runs on the owner's machines; one machine is a valid setup.

What was actually run and what was not: `STATUS.md`.

## Common weaknesses of agent-run product fleets

Weaknesses common to fleets of many products run by agents.
Status: **fixed in kit** = the kit ships code or templates that remove the cause (a repo still has to adopt
it, `ADOPTING.md`); **partly** = some of it is code, the rest is a rule; **not addressed** = a written rule only,
or nothing.

| Weakness | What the kit does | Status |
|---|---|---|
| Copy-pasted SDKs: the same SDK in many repos in several versions; its init wrapper in many variants | `core/watch`, `core/cashbook`: one copy per product, hash-tracked, one entry point per runtime, replaced by script on update | fixed in kit |
| Several autopilot runner shapes, no two run scripts identical | One runner module in `core/autopilot` for jobs, prompts, the steps around the agent and the records; scheduling and sessions belong to one agent host | fixed in kit |
| No single catalogue of apps; one service spelled several ways across systems | `fleet.json` is the only catalogue; `kit doctor --fleet` reports unknown ids | partly: services do not reject unknown ids yet |
| Runs written twice, rows stuck `running`, inflated run counts | Runner ledger: one row per `run_id`, upserts only; a dead run is closed as abandoned | partly: no scripted reconciliation between the owners |
| Many playbooks and release scripts write issue state | Rule: agents write only a `Fixes:` trailer, the runner moves the issue | partly: existing prompts must be cleaned by hand |
| Build jobs spend far more time queued than running; Simulator jobs wait behind each other | Steps declare the weakest `host`; one smoke per platform in `full`; matrices only in `extended` | partly: no dispatcher or queue |
| Build jobs canceled before starting; one build slot makes many jobs wait | Nothing | not addressed |
| The same gate run several times in one session; a deploy re-runs the whole check | Gate cache keyed by input bytes; `deploy` reuses `full`; two fix rounds, then stop | fixed in kit |
| Sessions start with a large context; very long sessions make most of the cost | Size caps above, `.rgignore`, module READMEs, on-demand skills | partly: the agent host's user-level config is outside the kit |
| Repos have no nested agent doc or ignore file; the same instruction pasted into many docs | Templates ship root and package `AGENTS.md`, `.rgignore`, one managed rules block | fixed in kit |
| Poll loops inside agent sessions burn turns, spend and session time | The runner runs the gate, the deploy gate and verify (a blocking poll command or a health URL) outside the agent session; pack release scripts are split into a submit and a poll half; inside a session it stays a rule (`standards/deploy.md` rule 3) | partly |
| Account-limit stops park agents for hours | Left to the agent host (skill `kit-agent-host`) | not addressed in the kit core |
| High coverage thresholds; agents write more test code than the risk needs | No coverage runs or thresholds in any template or gate; three reasons to write a test | fixed in kit |
| Release matrices of many device and OS configurations cost hours of build time a week | Pack gates: one smoke per platform; the matrix is an `extended` step | fixed in kit |
| Reports: too many, too long, no project name | The runner composes the report from run data: product name first, at most 6 lines, silent on routine success, one daily digest (`core/autopilot/README.md`) | fixed in kit |
| The same quantity (spend, users per day) differs between systems | `standards/hub.md`: every number shown once, from one owner; one definition of a day | not addressed: a rule, the kit ships no hub code; cashbook owns revenue: the entry call and the kit's server (`services/cashbook`) store it, nothing reads it into a hub and there is no collector |
| Drifted configs: every repo carries its own version of the same tool config | `core/config` presets are extended, not copied; pack config is generated once and gets change notes | partly: generated config can drift again |
| Stale checkouts and leftover worktrees; server scripts versioned by `.bak` copies | Rules in `standards/repo-layout.md`; the platform template has `infra/` | not addressed: rules only |
| Silent data failures: a CLI that always exits 0; events sent to a development database | Rule: a failed delivery exits non-zero | not addressed: rule only |
| No hosted CI; merge safety is a rule in the docs | By decision still no hosted CI: git hooks, the fast-gate rule in `AGENTS.md` and the runner run the gates | fixed in kit |
| Integration by hand: every fleet-wide change costs an agent session per app | Packs arrive wired to watch, cashbook and feedback; `kit update --apply-pristine` and `kit fleet update` | partly: customized files still need an agent |
| Test data in production telemetry, because a server guessed the environment | The environment is declared (`APP_ENV`), one resolver for watch, cashbook, feedback and pack scripts; unknown is never production (`standards/environments.md`) | fixed in kit for the wrappers; the live watch server still guesses for traffic that does not come from a kit wrapper |
| Many non-production and production labels and variable names for the environment | Four fixed names and one variable per runtime; the alias list to migrate from; skill `kit-environments` | partly: a rule and a resolver, an adopted repo renames by hand |
| A bare deploy command hits production | Pack deploy scripts require the target; the web config has no deployable top level; doctor finding `deploy-no-target` | fixed in kit for web, service and discord; native release scripts keep an explicit subcommand |
| Staging bound to production stores | Doctor finding `env-store-shared` (error) on hosting configs; the telemetry key check `watch-key-nonprod` | partly: env files, native build settings and payment modes are a rule only |
| Consumers learn a provider from prose and do not know which identity to use; a provider tested with consumers' real accounts | `provides` / `uses` in `fleet.json`; health responses carry product, environment and release; doctor finding `foreign-nonprod`; test identities as a rule | partly: no resolver, no per-consumer credentials, the identity check is a skill step |
| A product with a missing cost credential ran unguarded in production and nothing noticed; cost of record has no environment | In production a missing credential stops the process; every entry carries product id and environment; cost is recorded in every environment | partly: the wrapper and the kit's cashbook server tag every entry with its environment; that server is not deployed yet (`STATUS.md`) |
