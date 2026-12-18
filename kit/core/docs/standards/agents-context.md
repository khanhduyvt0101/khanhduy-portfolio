# Standard: agent context budget

Part of `engineering.md` (section 7); rule numbers here stay for links, and `engineering.md` wins where
the two differ.

Applies to every file an agent loads or reads. Contract: `docs/ARCHITECTURE.md` section 9.

1. Root `AGENTS.md` MUST be at most 4 kB: what the product is, the package map, the commands, the hard rules.
   Why: the start block is re-sent with every turn, so each kilobyte there is paid on every turn of every session.
   Check: doctor finding `agents-too-large`.

2. `AGENTS.md` is the one rule set, whatever the agent tool (the documented host is Hermes Agent, which loads
   it as a context file; `gates.md`). A tool that loads another file gets one pointer file and no second rule
   set: the template ships `CLAUDE.md` with the single line `@AGENTS.md`. Tool-specific hook files
   (`.claude/settings.json`) are optional conveniences; no rule may depend on them.
   Why: two rule files drift apart and give agents conflicting rules.
   Check: doctor finding `claude-md`.

3. Each package and pack MUST have its own `AGENTS.md` of at most 2 kB. Platform rules MUST NOT go in the root.
   Why: root rules load in every session; a package doc loads only where its rules apply.
   Check: doctor finding `package-agents-too-large`.

4. A shared rule MUST be written once, in a managed block (`<!-- kit:begin <id> -->`): kit rules in `rules`,
   company rules in `company` (from the platform repo). It MUST NOT be copied into prompts, package docs or skills.
   Why: a copied rule drifts, and is paid for in tokens everywhere it is loaded.
   Check: `rg -c 'Green only' -g '*.md'` matches only `AGENTS.md`; doctor findings `managed-missing`,
   `company-block-stale`.

5. `.rgignore` MUST list `kit/core/`, the bulk-data directory (fixtures, i18n, generated code) and lockfiles.
   Hide tests, if at all, as directories (`test/`), never with file globs: a search that names the directory
   still finds them. `kit map` and the doctor size check keep test files that are hidden there.
   Why: agents mostly search and read through shell tools; generated and fixture text floods their results.
   Check: doctor findings `rgignore-missing`, `rgignore-core`; `rg --files | rg '^kit/core/'` prints nothing.

6. Every core module MUST ship a short `README.md` (at most 80 lines) with its public API. Agents MUST read
   that, not the source, unless the task is a kit update.
   Why: core source is far larger than its API; reading it costs many tokens and changes nothing.
   Check: no `kit/core/*/README.md` or `kit/core/*/*/README.md` is above 80 lines.

7. Hand-written source files MUST stay under 500 lines. Registry UI copied as published (shadcn and other
   component registries) is not hand-written: it lives in the `ui` alias directory of `components.json`, one
   subfolder per third-party registry, and the size check skips that directory.
   Why: a long file is re-read whole for every small edit, and each read stays in context; splitting registry code
   forks it from its next re-sync.
   Check: doctor finding `file-too-long`.

8. Knowledge MUST be pulled on demand: a skill in `.agents/skills/`, a standard in `kit/core/docs/standards/`,
   a module `README.md`, or `kit context`. Long user-level docs MUST NOT be loaded at session start; user-level
   rules stay at or under 4 kB.
   Why: user-level files are added to every session, whatever the task.
   Check: the user-level rules file of the agent host's autopilot profile is at most 4096 bytes.

9. A job prompt MUST be at most 6 kB. Procedures MUST be skills or files read only by that job.
   Why: the prompt is re-sent with every turn of the job.
   Check: doctor finding `autopilot-job` (prompt file missing or above 6144 bytes).

10. Agents SHOULD read `.kit/map.md` to locate code before searching. Plain `rg` stays valid.
    Why: agents spend many turns exploring before the first edit; a map shortens that.
    Check: `bun run kit map` leaves `git status --short .kit/map.md` empty. Doctor does not check freshness.

11. Docs and prompts MUST NOT mention vendors, bots or flows that were retired.
    Why: stale names send agents after systems that no longer exist.
    Check: `rg -n -i '<retired name>' -g '*.md'` returns nothing. Doctor does not detect stale docs.

Lessons agents record while working, and where: `working-style.md` rules 21-25. Quiet output: `gates.md` rule 5. The separate agent-host profile for autopilots: `autopilot.md`. Why these
numbers matter: `docs/GOALS.md` in the kit.
