# gates

The engine behind `kit gate fast|full|deploy|extended`. Products do not call it directly; they add steps in
`kit.config.ts` or get them from platform packs (`.kit/packs/<id>/pack.json`).

A step is `{ id, run, cwd, inputs?, outputs?, host?, timeoutSec?, after?, fallback? }`. `run` is one command line, executed through the system
shell (`sh` on POSIX, `cmd` on Windows): keep it a plain command without shell-specific syntax.

- `inputs` (globs) give the cache key (command + cwd + content of matching files) and the affected-only selection.
  `kit/core/**`, `kit.config.ts` and `.kit/packs/**` are inputs of every step: a kit update re-runs all of them, except
  for kit files no step reads (docs, Markdown, the autopilot runner apart from its config types `src/types.ts`).
  A step without `inputs` always runs, except in `deploy` when `full` already passed it on the same tree.
  A step's inputs also take every workspace package its directory's package.json depends on (`workspace:`,
  transitively; Kit modules aside, they are keyed by reach): a shared package change re-runs its dependents.
- `outputs` (repo-relative files or directories the step produces): the cache stores the pass, not the artifact, so a
  hit counts only while every output exists; otherwise the step re-runs. Declare them on build steps.
- `{changed}` in `run` expands to the changed files (filtered by `inputs`); the step is skipped when there are none.
- `{key}` in `run`, `cwd` and `inputs` resolves to the package path recorded in the manifest.
- Steps sharing a `cwd` run in order; different directories run in parallel (`gates.jobs`, default 4). Steps whose
  work runs on the build queue (`gates.remote`, `host: "buildq"`, a pack step with `host: null`) are a group of their
  own per directory, outside `jobs`: they run beside the local steps there, so a step that reads what another writes
  names it in `after`.
- `after: [id, ...]` orders steps (a build before the deploy plan that reads it): the step starts once those steps of
  the same gate run passed (`ok` or `hit`). A dependency that failed or was skipped skips the step with the reason
  (`after web:server:build: failed`), never a pass, except a dependency with nothing to do in an affected-only run
  (`unaffected`, `no changed files`): then the step decides for itself whether it is affected; an id not in the run, or a cycle, fails it. Product steps name full
  ids (`web:server:build`), pack steps ids of their own pack. Caching is per step as before. Without `after`: parallel.
  A product adds order to a pack step without redeclaring it: `gates: { steps: { "web:server:typecheck": { after:
  ["types:gen"] } } }` in `kit.config.ts` is merged with the step's own `after` (ids that are steps of another gate only
  are dropped where they do not run); `outputs` there replaces the step's declared outputs (a framework that writes
  `out/` instead of `build/`); override keys not in the gate are in `--plan`'s `data.unknownOverrides`. Without `run`, `inputs` adds files the pack command also reads.
- `fallback` (pack steps): used instead of `run` when `run` is `bun run <script>` and the package in `cwd` has no such
  script. The web pack's typecheck steps fall back to `bun tsc --noEmit -p .`; `kit adopt` lists the packages that
  use it (`pack-step-fallback`). Add the script to the package to run your own; `--plan` shows the command used.
- `host` names a capability or a list of them (`xcode`, `simulator`, `signing`, `android-emulator`, `docker`, `go`, an
  operating system `linux` / `macos` / `windows`, or a name of your own); the machine needs all. Its capabilities come
  from env `KIT_HOST_CAPS` (comma separated, taken exactly as written), else from the machine's file `KIT_HOST_CAPS_FILE`
  or `~/.config/kit/host-caps` (declare own names there once, so hooks and crons without the variable skip nothing).
  Neither set: they are detected once per process, only
  for what the steps ask: the operating system, `xcode` (build tool on PATH), `go` (on PATH), `simulator` and `docker` (the tool
  answers within 2 s), `android-sdk` (SDK directory variable set and present), `android-emulator` (emulator binary in
  it). `signing` and names of your own are never detected: declare them. `data.host` says `declared` or `detected`.
- Tool steps and the host offload: a step needing a tool capability the calling machine has (`host: "docker"`), or one
  whose command or a repo script it names calls docker without declaring it (`wants: ["docker"]`, never a reason to
  skip), runs on the calling machine when the gate offloads itself (the build-queue lane may lack the tool), with the
  steps after it; build steps before it that declare `outputs` run here again. The caller lacks the tool and
  `gates.remote` is set: the step goes there with `{needs}` = the tool, so the queue places it on a host with that cap.
  Neither: it stays in the job, and a skip there fails a posted gate as `incomplete` naming the tool.
- A step the machine cannot run is skipped, not passed, unless `gates.remote` is set (below). The gate still exits 0 but is
  `passed, incomplete (N steps need: ...)` with `data.incomplete`, `data.needs`, `data.needsHost`. `--strict` makes
  that exit 5: releases call `kit gate deploy --strict --platform <pack>` (repeat or `a,b`), which counts only the
  skipped steps of those packs and the product's own; other packs' stay reported as incomplete. The other packs'
  release steps (gate `deploy`: archive, signing and release checks) are left out; their `full` steps still run.
- Passes are recorded per checkout and OS user in Git's common directory (`kit-gate/`), shared by linked worktrees.
  Non-Git trees keep passes in `.kit/cache/gate/`. Failing output stays in each worktree's `.kit/cache/logs/`.
- `gates.disable` in `kit.config.ts` drops steps by id; a trailing `*` matches a prefix (`web:*`).
- `gates.remote` (optional) is a command template for steps needing a capability this machine lacks, e.g.
  `build-run --cap {needs} -- {cmd}`: `{needs}` = missing capabilities, `{cmd}` = the step command quoted, `{cwd}` = its repo-relative directory (`.` for root), `{id}` = step id. The step
  is then `ok`/`failed` with `via: "remote"` (cached only on exit 0, keyed by the rewritten command). It runs with the
  step's cwd; the remote tool decides what it syncs and must not forward local secrets. Its timeout is the step's own
  plus `gates.remoteWaitSec` (default 1800 s): pack timeouts are sized for running, a remote runner may queue first.
  Every step runs in its own process group: on timeout (or when the gate itself is stopped) the group gets SIGTERM,
  then SIGKILL 15 s later, and the step fails within that bound. A remote tool should cancel its remote job on
  SIGTERM (`build-run` does); one that ignores it is killed with the rest and its job is left to the remote side.
- `kit gate <name> --plan` lists the steps without running them. `deploy` = `full` steps + deploy steps;
  `extended` holds slow or broad suites and is never a merge gate. Rules: `docs/standards/gates.md`.

A package no pack covers is the product's own: declare its steps in `kit.config.ts`. Example, an SPA client (static
build served by a Worker with an `ASSETS` binding; any host works the same, only the plan command changes):

```ts
gates: {
  full: [
    { id: "client:typecheck", run: "bun tsc --noEmit -p .", cwd: "packages/client", inputs: ["packages/client/**"] },
    { id: "client:test", run: "bun run test", cwd: "packages/client", inputs: ["packages/client/**"] },
  ],
  deploy: [
    { id: "client:build", run: "bun run build", cwd: "packages/client", inputs: ["packages/client/**"],
      outputs: ["packages/client/build/client"] },
    // reads the finished build; the deploy config names its environments (env.production, env.preview), no default
    { id: "client:plan", run: "bun run deploy:plan", cwd: "packages/client", inputs: ["packages/client/**"],
      after: ["client:build"] },
  ],
},
```

API (`src/index.ts`): `runGate(options)`, `verdict(outcome)`, `unproven(steps, results, platforms?)` (the skipped
steps `--strict` refuses), `hostCaps(wanted)`, `formatResults(results)`, `listFiles(root)`, `changedFiles(root, base?)`,
`stepKey(root, step, files)`, `matchesAny(path, globs)`, `trimTail(output)`. Contract: `contract.test.ts`.
