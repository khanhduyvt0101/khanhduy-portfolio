# Standard: builds

Applies to build and test steps that need more than the current machine can give (Xcode, Simulator, signing,
Android emulator, Windows, containers). Where steps run: `hosts.md`. Sizing: `docs/RESOURCES.md`.

1. A step that needs a capability MUST declare it in `host`, and MUST declare the weakest one that works.
   `signing` is for release steps only.
   Why: Xcode-only jobs queued behind Simulator jobs wait far longer than they run; a step that declares
   signing is pinned to the few machines that can sign.
   Check: `rg -n '"host": *"signing"' .kit/packs kit.config.ts` matches deploy steps only.

2. Build once, then test without building, on the same machine, in one gate run.
   Why: every extra job queues again, and queue time on a busy build machine dwarfs the run time.
   Check: `bun run kit gate full --plan --json`: one build step per platform; test steps do not rebuild.

3. Build caches MUST be shared per product on each build machine. They MUST NOT be keyed by worktree or branch.
   Why: a cache per worktree costs a full compile and gigabytes of disk for every new worktree.
   Check: one cache path per product on the machine; the build log of a fresh worktree shows cache hits.

4. `gate:full` MUST run unit tests plus one smoke test per platform. The full device or configuration matrix
   MUST run only in `gate:extended`, never at merge or release (`gates.md` rule 1). A mobile smoke step
   runs the tests once on one configuration, not a matrix behind one step (`testing.md` rule 10).
   Why: a full device or configuration matrix costs many machine hours a week and would block every merge.
   Check: `bun run kit gate full --plan --json` shows one smoke step per platform; the mobile smoke script
   targets one device/configuration.

5. A green result for the same tree and step MUST be reused on the machine that proved it (`gates.md` rule 7).
   Why: re-running a passed suite on the same commit wastes machine time and lets a flaky run flip the result.
   Check: a second `bun run kit gate full` on the same tree reports the step as `hit`.

6. Secrets MUST NOT appear in a step's command line. The step reads them from the environment by name.
   Why: a command line is readable by anyone who can list the machine's processes or jobs.
   Check: `rg -n 'KEY=|SECRET=|TOKEN=' kit.config.ts .kit/packs` returns nothing.

7. Build, release and deploy scripts MUST NOT use fixed sleeps. Poll health or state with a timeout
   (long external waits: `deploy.md` rule 3).
   Why: a fixed sleep is either too short (flaky) or too long (wasted); long external waits block the job.
   Check: `rg -n 'sleep' packages/*/scripts` returns nothing.

8. Steps that do not need macOS MUST NOT run on the Mac that has the Simulator.
   Why: the Simulator Mac is the scarcest machine; web and Android steps there queue behind native jobs.
   Check: those steps declare no Mac capability; see `hosts.md` rule 2.

## Not built yet

- A build dispatcher (routing by capability, queue position and ETA, statistics): optional `services/buildq`, coming; any tool works through `gates.remote`.
- In-place retry of a flaky step. Until then: `testing.md` rule 6.
