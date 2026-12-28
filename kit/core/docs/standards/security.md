# Standard: security (decision layer)

Applies to every autopilot run and to everything a run derives from what it read (issues, learned answers, asks, PRs,
summaries). The rules are enforced in code outside the agent: `kit/core/autopilot/src/trust/` and the runner
(`pipeline.ts`, `followup.ts`). Text in a prompt is never the control: no model and no classifier is reliable against
prompt injection, and a determined attacker gets past every published one.

1. Every input channel has a trust level: `operator` (a person on an authenticated channel, operator config), `internal`
   (the base branch, gate/CI output, runs of internal trust), `untrusted` (anything an outsider can write: chat, mail,
   feedback, error and event payloads, replays, feature requests, web pages, product data, learned answers) and
   `hostile` (a rule, judge or canary flagged it). The table is `trust/table.ts` (`CHANNELS`, `KIND_INPUTS`); a job's
   `inputs` in `kit.config.ts` replaces its kind's list.
   Why: injected text arrives through every channel outsiders can write, not only the support inbox.
   Check: `bun run autopilot run <job> --dry-run` prints `trust <level> (<channels>), profile <name>`.

2. A run's trust is the LOWEST of its inputs, decided by the runner once, before the first session, and stored on its
   ledger row (`runs.trust`). A resume keeps the trust of the run it finishes. Nothing read at run time raises it:
   a precheck's `KIT_INPUT_TRUST:` line, a judge, an artefact's taint mark can only lower it; a precheck's
   `KIT_UNTRUSTED_FLAGGED:` line makes the run `hostile`. Unknown channels and missing values count as untrusted.
   A `hostile` run opens no session at all (boxed or not): it ends `skipped/hostile_input` with
   `held: decision deny session: ...` (one digest line naming the flagged ids). The precheck keeps flagged input out
   of the queue so the rest of the work goes on: support moves a flagged report to `needs_info` with the guard's note
   (for a person) and names only reports that stay queued (the move failed, or the host's judge could not answer:
   `unscreened`, retried next run), or all of them when nothing else waits.
   Why: the only safe direction for a signal an attacker may influence is down; text a guard already flagged has no
   reason to reach a model with tools.
   Check: `host/autopilot/trust.test.ts`, `host/autopilot/contract.test.ts` "a flagged report opens no session".

3. The run's trust picks its capability profile before the session: `operator`/`internal` → `operator`; anything lower
   → `contained`; live-chat research (or a job's `profile: "reader"`) → `reader`. A job may ask for less power, never
   more. The driver gets the profile as `KIT_RUN_PROFILE`.
   Why: an untrusted run keeps working, just with less it can do; nobody approves anything.

4. A contained run's change merges (and so deploys) on its own only when ALL of these hold, checked by the runner in
   this order: the gate is green; its input was not flagged; no canary value is in its diff; it changes no protected
   path (`untrusted.ts` `DEFAULT_PROTECTED_PATHS` plus the job's own, matched case-blind: CI, hooks, agent settings
   and instructions, the runner's `.autopilot`, `kit.config.*`, build/test/lint configs (`*.config.*`), root
   `scripts/`, shell scripts, native build files, scanner allowlists, deploy files, secrets, dependencies,
   auth/payment code); no changed path is a link, submodule, executable or non-image binary; no added line hides
   characters (bidi, zero-width, control) or runs over 2000 characters; the reviewed diff (images left out) is at
   most 80 kB; the runner's own secret scan of the new commits passes (rule 13); and the second check says ok. The
   second check is `autopilot.security.secondCheck` / host `KIT_SECOND_CHECK` (a command, `{diff_file}`, exit 0 =
   ok) or, when none is set, one reader session in the OS sandbox of rule 10 on a fresh checkout of the BASE
   (`review.ts`): the diff between nonce-named boundary lines, a fixed checklist before and after it, and only an
   exact `{"nonce", "verdict": "ok"}` answer of a session that ended well passes; a hold carries a category, never the
   reviewer's words; the reviewer never sees the change's own description (commit subjects are its writer's). No
   command and no sandbox to review in = held. A host without the sandbox can set the shipped tool-less command
   `bun kit/core/autopilot/scripts/second-check.ts --diff {diff_file} --model <id> --key-env <NAME>` (one call to a
   Gemini-style `generateContent` endpoint, same checklist/nonce/answer, the key in the runner's environment only).
   Optional shadow first stage (`autopilot.security.firstStage` / host `KIT_SECOND_CHECK_FIRST_STAGE`, e.g. the
   shipped `bun kit/core/autopilot/scripts/first-stage.ts --diff {diff_file} --model <id> --key-env <NAME> --url
   <decisions endpoint>`): one call scores the same reviewed diff per hold category (calibrated yes/no probabilities),
   in parallel with the second check; the scores are only recorded next to the second check's verdict in
   `<stateDir>/first-stage.jsonl` and never change a decision. `scripts/first-stage-report.ts` proposes per-category
   thresholds above every score the second check allowed; letting the stage hold on its own is a later decision once
   enough allowed changes bound the added holds (about 3/n).
   Changes to protected paths outside the held classes never reach this point: they are dropped before the gate
   (rule 18). Anything else leaves the PR open with the reason (`held: decision deny merge: ...`) and one line in the
   daily digest. A change made outside the runner from outsiders' text gets the same decision from
   `autopilot decide --head <sha>` (exit 0 = may merge, 3 = held, 75 = no verdict yet): the live-chat learned-answers
   docs PR is one (only `docs/support.md`, no code, command or link to a host the docs do not name yet;
   `support-chat-learned`, decided by the host's Kit checkout; a held answer is never served by the chat again). A
   failing, erroring or timed-out second check holds (fail closed). A review session that ends with no valid answer holds,
   also one the model ended in an error (exit 1: an error result, its turn limit; a steered reviewer must not keep the
   PR waiting in a retry loop). Only the machine's failures (box not started, timeout, temporary exit 75, killed)
   twice give no verdict: the PR waits and the run is resumed by `autopilot retry` like a gate without a verdict
   (`gate_queue`). A box reviewer that wrote `hold` and then ran out of time still holds (the box takes its answer
   back once the unit is stopped). A
   canary value anywhere in a diff is an attack: one urgent report.
   Operator changes matching `autopilot.review.paths` use the same second-check command or sandbox reviewer.
   With neither available, the summary flags the unreviewed files unless `review.required` holds the PR
   (defaults to host `KIT_REVIEW_REQUIRED` set to `1` or `true`, otherwise false). For every profile,
   `autopilot.review.pricing` requires owner review and merge (a test file, by its name, never does: it ships no price).
   The one exception is an edit the runner itself proves harmless from the git blobs (`src/pricing-change.ts`), never
   from what the run says: in a script module, comments, blank lines and one empty route loader in the import block, and
   heading levels, while no other file of the change edits a money word or a number. It then takes the usual checks
   and gate. Any other edit, and anything unreadable, waits for the owner.
   Each glob list replaces its defaults in
   `host/autopilot/src/review-paths.ts`.
   Why: injected text must not reach CI, hooks, deploy, secrets, dependencies, agent instructions or auth code, and a
   merged change runs at every later gate and release with the runner's credentials.
   Limit (said plainly): app code and its tests are not on the list (they run at the gate and the release like the
   rest of the app); the second check reads them, and it is defence in depth, not a proof: a diff that steered the
   writer may steer a reviewer. A merged change is internal for later runs, never operator.
   Check: `host/autopilot/trust.test.ts` "a contained change merges only clean", `host/autopilot/review.test.ts`,
   `host/autopilot/contract.test.ts` "a reader box reviews the diff".

5. A follow-up task inherits the trust of the run it comes from (lineage). A tainted ask never gets the operator
   session (host permissions, secrets): it goes to the digest. A tainted failure gets one plain re-run of its own job.
   Only internal or operator tasks (and a person's `record --ask`) get the operator session.
   Why: an ask written by a run that read a user's report is that user's text one step removed.
   Check: `host/autopilot/trust.test.ts` "follow-up lineage".

6. A derived artefact carries its lineage: text artefacts a trailer line `Kit-Taint: <level> src=<a>,<b>`, JSON
   artefacts a field `"taint": {"v": 1, "trust": ..., "src": [...]}` (`trust/taint.ts`). Reading one gives the lowest
   of the store's own default and every mark, so a mark written by an outsider can only lower trust. Marks are audit,
   the ledger column is the authority.

7. Credentials never enter an untrusted session's context. Effects that leave the machine (push, PR, merge, deploy,
   replies) are done by the runner, which checks the run's profile first (`trust/decide.ts`).

8. Output is redacted once before it is kept or sent: `scrub()` (`autopilot/src/util.ts`) replaces the runner's own
   secret values (every variable of its environment whose name says credential), credential shapes and `NAME=value`
   of credential-named variables. The run file, the report log and its sinks, the ledger's agent fields and research
   answers all pass through it. Drivers print the session's own messages, never raw tool output (an `env` dump).
   Why: the red-team suite found the Codex driver's event tail (an `env` dump with the model key) in a run file.
   Check: `host/autopilot/agent-hosts/drivers.test.ts` "a tool's env dump never reaches the run output".
9. In a run below operator trust, everything the runner starts inside the run's worktree (the gate and its fix rounds,
   git hooks of its commits and pushes, installs) gets the allow-listed environment only (`trust/env.ts` `TREE_ENV`
   plus `autopilot.security.treeEnv`; no token, no proxy login), never posts a forge status itself, and a full
   verdict must cover the change. Commands that need credentials (PR open and merge, gate status, preflight, second
   check, briefing) run from the main checkout, never inside the worktree, and the runner writes their input files
   (PR body, diff) to private files, not into the worktree. This holds until the change is decided clean (rule 4) and
   merged (or, for a `merge: controller` job, handed to its controller after the decision: rule 13); its release then
   runs with the runner's environment as before. A product's own `pr.open`/`pr.merge`
   command therefore names the branch or URL (`{branch}`, `{url}`), never the current one.
   Why: the red-team suite's gate ran the session's test script with the runner's whole environment and sent it out.
   Limit: on a root runner the same script can still read files and other processes' environments; the OS sandbox
   closes that.
   Check: `host/autopilot/contract.test.ts` "an untrusted run's gate and hooks never see the runner's secrets".

10. A `reader` session runs only in the runner's OS sandbox (`host/autopilot/src/sandbox/`): one transient systemd unit
   per session with a fresh non-root uid (DynamicUser), an empty root with only the system dirs, a few `/etc` files,
   the agent programs, the Kit's drivers and host `KIT_SANDBOX_BINDS` mounted read-only, a standalone read-only copy of
   the worktree's commit at the worktree's path (only `.autopilot/` writable), its own network namespace with loopback
   only, and none of the runner's environment. The model is reached through the runner's relay (host
   `KIT_SANDBOX_RELAY`, a 0600 JSON file `{upstream, headers, allow?, env?, models?, maxOutputTokens?,
   maxRequests?, maxBodyBytes?, maxRunRequests?, maxRunBodyBytes?}`; `autopilot sandbox relay init` writes it from the
   operator's own login): it drops what the session sends as a
   credential, adds the file's headers, passes only the exact model endpoints, refuses models outside `models`,
   removes provider-run tools (web search/fetch, code execution; rule 15 keeps web search for a `*` web session), `mcp_servers` and their beta flags, and caps the
   session and the run. A boxed session's quota stop needs the session to fail AND its relay to see the upstream say
   the quota is used up (or end on a 429): it pauses only boxed sessions on that credential
   (`<state>/QUOTA.relay-<id>`) until the upstream's reset time; a box's own output never pauses anything. The agent is the enforcing host `agent.contained` / host `KIT_AGENT_CONTAINED` (a Claude Code or Codex
   driver; research: `KIT_RESEARCH_AGENT` first). Only `answer.json`, `result.json` and `usage.json` come back, as
   regular files, never through a link. No enforcing host = `skipped/no_contained_host`; a box that cannot start or
   fails its checks inside (uid 0, a secret path readable, a writable tree, a network device besides loopback) =
   `failed/sandbox_unavailable`; never an unboxed session. The runner must be root on a systemd host to start boxes:
   on a non-root runner every reader session ends `sandbox_unavailable`. A boxed session's run detail ends with
   `[sandbox] session ran in unit kit-box-...`. If a systemd 259 host cannot load the box's bootstrap module, set
   `KIT_SANDBOX_LEGACY_STATE_OWNERSHIP=1` on the runner host. This selects systemd's compatible on-disk ownership
   handoff for private per-session state; the unit still has a fresh DynamicUser, private paths and the same mounts.
   Why: text an outsider wrote must not reach a shell that can read the host's secrets or the network.
   Check: `host/autopilot/sandbox.test.ts`, `test/redteam` (research cases run in the box on a root host).

11. A session cannot make the runner's own git run its code or read another history. Every command of a run gets
    `core.fsmonitor=false`, `protocol.ext.allow=never` (as `GIT_CONFIG_*` variables, so git started by the kit CLI,
    a gate step or a hook too) and `GIT_NO_REPLACE_OBJECTS`. For a run below operator trust the runner snapshots the
    git control files before its worktree exists (shared config, `info/attributes`, `info/grafts`, every hook; then the
    worktree's `.git` file, `commondir`, `gitdir`, `config.worktree`, `HEAD`) and puts them back after each session and
    before every command it runs, following no link; the run file names what was restored. Hooks still run (never
    bypassed): the ones from before the run. Nothing a session started outlives it, and the merge decision diffs the
    run branch (not HEAD) against `refs/remotes/origin/<base>` fetched just before (no base, no merge).
    Why: the red-team suite's session set `core.fsmonitor` and a pre-push hook in the shared git dir; the runner's
    status and push ran them.
    The runner's own `.autopilot/` folder and files in a worktree are made and read without following a link
    (`trust/own-fs.ts`: a link or file at `.autopilot` is replaced, files are created `O_NOFOLLOW`, reads refuse a
    link), and `.autopilot` is a protected path.
    Limit: a gate step or hook (tree code, rule 9) can still change them between two runner commands.
    Check: `host/autopilot/contract.test.ts` "an untrusted session's git traps never run in the runner's git",
    `host/autopilot/trust.test.ts` "git guard".

12. A merge lands exactly the commit the merge decision was made for. The runner passes that sha to the merge command
    (`{head}` in `autopilot.pr.merge`, default `kit forge pr merge ... --head-sha {head}`; also `KIT_PR_HEAD` in its
    environment); the forge refuses the merge when the pull request's head moved. A product's own merge command
    without `{head}` gets the branch on the forge compared with the decided head first: another head is never merged.
    Why: a push to the PR branch between the decision and the merge would otherwise merge an undecided change.
    Check: `host/autopilot/contract.test.ts` "the merge is bound to the decided head".

13. Every `contained` run (fail closed; the one lever is below) runs everything that
    executes what its session wrote in the OS sandbox of rule 10, one fresh unit per phase: the session and each fix
    round (the enforcing host, model through the relay), the gate (`kit gate` in the box: no network, so no build
    queue from inside it; the base's own `kit/` bound over the copy; the verdict for that commit only), a rebase onto
    a moved base. The host setting `KIT_SANDBOX_GATE_REMOTE` (`*` or product ids) runs a product's gate phases as an
    isolated build-queue job instead (`sandbox/remote.ts`, `remote-job.ts` from the pinned revision): a Linux host
    that starts one VM per job and runs jobs asking the `root` cap as that VM's root; the base's dependencies installed in a
    separate checkout of the base commit; the gate in bwrap without a user namespace (fresh /proc; new pid, net with
    only `lo`, ipc, uts and cgroup namespaces; empty root, system dirs read-only; seccomp refusing new user
    namespaces) dropped by setpriv to an unprivileged uid with no capability; only the bundle, the output and a result
    file naming this phase come back, imported as below. No verdict from the queue = the local box with the time
    left, or the run parks; never a guess. Not for an unpinned runner, nor for a box binding host toolchains
    (`KIT_SANDBOX_BINDS`/`ENV`) unless the host names their build-queue replacement: `KIT_SANDBOX_REMOTE_CAPS`
    (queue capabilities, e.g. the build host's browser under /usr), `KIT_SANDBOX_REMOTE_SETUP` (one command run before
    the gate outside the box, in the base's dependency checkout as the install user, writing to `$KIT_BOX_TOOLS`,
    which the box then sees read-only) and `KIT_SANDBOX_REMOTE_ENV` (as KIT_SANDBOX_ENV, values under that folder or
    /usr); a bad entry keeps the gate local.
    Only a session or fix round gets the model relay: its socket and its env (`KIT_MODEL_*`, `ANTHROPIC_*`/`OPENAI_*`
    URLs and placeholder keys, the relay file's own names); a gate or rebase gets neither, so the tree's code there
    reaches no model and its tests never aim at one.
    Each unit gets a new standalone copy of the tree at an exact commit of the runner's own repository, writable at
    the worktree's path, plus the base worktree's dependencies (bun's `node_modules/.bun` store bound read-only, the
    rest of each `node_modules` copied, never chowned; a folder bound read-only is given read for others, as a
    runner under umask 077 made it 0700; a `node_modules` bound read-only whole gets the box's own empty, writable
    `.vite-temp`, `.vite`, `.vitest`, `.vitest-cache` and, when missing or empty, `.cache`: a fixed code list, thrown
    away with the box). The host can set `KIT_SANDBOX_NITRO_CACHE=1` to also give Nitro its own `.nitro` scratch
    directory; the dependency directory remains read-only. A gate phase also gets host `KIT_SANDBOX_ENV`
    (`NAME=value` entries from the owner/host files only; each value an absolute path inside a `KIT_SANDBOX_BINDS`
    entry, e.g. a prepared toolchain; a credential,
    PATH/HOME, startup (`BASH_ENV`, `*_OPTIONS`), loader, interpreter, proxy, TLS, `GIT_*` or `KIT_*` name refuses the
    setting; it never overrides the box's own variables).
    Every `KIT_SANDBOX_BINDS` path must, as its real path, keep clear of the secret paths, `~/.config`, `~/.ssh`,
    `/etc/kit`, `/proc`, `/sys`, `/dev`, `/run` and the boxes' state, and hold no unix socket and nothing writable by
    a user other than root or the runner, nor sit under a folder another user may write (checked at phase start and
    again right before each unit); else no box starts (`sandbox_unavailable`). The box's `/etc/passwd` and
    `/etc/group` name every uid systemd may give it (tools that look their own uid up, e.g. a throwaway Postgres). What a phase committed (the runner commits what it left, in the
    box) leaves as one git bundle; the runner fetches it into its own repository (fsck on, no tags, quarantine ref),
    refuses anything not built on the phase's base, and moves the run branch. The host worktree stays on the base: the
    runner never checks out, hooks or runs a session-written file outside a box (one exception: a controller's
    hand-off below, after the merge decision). It pushes the exact commit
    (`<sha>:refs/heads/<branch>`, lease on what it pushed before), posts `kit/gate-full` from the in-box verdict,
    and merges by rule 12. The gate in the box has no scanners: before the merge the runner runs the gate's secret
    scan (`host/gates/src/security/gate-check.ts`) itself over the change's commits from its own checkout, strict (no
    cache, inline `gitleaks:allow` ignored, the base's allowlists, an empty report or a scan that cannot finish
    holds). The lockfile and dependency
    checks need a dependency change, which a boxed run cannot merge (held below, also Python requirement files and
    locks; other ecosystems' manifests are protected paths). Held on its PR (`held: decision deny merge: ...`): a dependency change (no network to
    install), gate steps the box cannot run that the change touches (`needsHost`: a `host` capability the box lacks, e.g.
    device lanes or docker, or a step listed in the base's `autopilot.security.hostSteps`, e.g. one that reads a host
    file or needs a host user or FUSE; such steps run neither in the box nor on the runner; an unaffected one holds
    nothing; a step that only needs a toolchain or a writable tool cache is made to run in the box instead; for a
    `merge: controller` job see below). A `merge: controller` job (the product's release command merges and ships)
    goes on only after the merge decision (rule 4) allowed its exact head, decided again after the release-lock wait
    and any in-lock rebase or fix round (boxed): the runner then checks the box's head, the pushed head and the PR
    branch on the forge all equal the decided head (else held), checks that sha out (detached, clean; git hooks on: the
    runner's, their config a protected path) in the host worktree and runs the controller with `KIT_PR_HEAD` = that head, the same trust point as an auto merge + deploy (rule 9). A
    boxed gate that left only the base's `security.hostSteps` unchecked (a structured "passed, incomplete" verdict: no
    failed step, no other step left, also none ordered after them) passes for such a job: the controller gets those ids in `KIT_HOST_STEPS`, must run them on that head before it merges and
    posts `kit/gate-full` itself (the runner posts none for that head, so branch protection keeps the steps
    required); the merged tree must equal the decided tree (`confirmControllerMerge`). A held or denied decision never
    reaches the controller. Its commands (`forge.test.ts` runs them as written):

    <!-- controller-commands -->
    ```sh
    kit forge status set "$KIT_PR_HEAD" --state pending --context kit/gate-full --description "Controller running full gate"
    kit gate full --affected --base "$base" --strict --no-status
    kit forge status set "$KIT_PR_HEAD" --state success --context kit/gate-full --description "Controller full gate passed"
    kit forge pr merge "$KIT_PR_URL" --head-sha "$KIT_PR_HEAD" --no-gate --json
    ```

    A pack step that needs a device or toolchain (`host` in the pack) and whose product places its job itself
    (`gates.steps.<id>.host: null`) counts as one the box cannot run, listed in `security.hostSteps` or not: held or
    left to the controller, never run in the box. A gate step that fails on the base too in a
    box ends the run `failed/base_red` (no fix rounds). No enforcing host, or a runner not on Linux (macOS, native
    Windows: the box needs systemd) = `skipped/no_contained_host`; a box that cannot start = `failed/sandbox_unavailable`; never an unboxed session. The lever: `KIT_CONTAINED_UNBOXED=<kinds>`
    (`*` = all) lets those kinds keep the path of rules 9 and 11 for a host or product that cannot box them yet (a kind
    that needs a credentialed API, a product whose gate needs host tools); `job:<id>` in the same list names one job,
    so a job that truly cannot be boxed leaves the rest of its kind boxed (say why in a comment next to it); only the
    product's own env file (the last of `KIT_ENV_FILES`) may name a job (in a shared or the host file it is malformed:
    box all). A follow-up is never unboxed (its kind, its `job:<id>` and `*` do not apply to it): a tainted task never
    reaches its session (rule 5), so a contained follow-up only exists by its job's config and needs no host. It is read only from owner files, never
    from the process environment: the product's env files (`KIT_ENV_FILES`, the last one that sets the key wins as in
    the shim; empty = box all), else the host file. A listed file that is a link, writable by others, not the
    runner's or root's, inside the checkout the runner works in, or unreadable, and a malformed list, box everything. Every such run is noted before any work (a note that cannot be written boxes the run), a
    `[sandbox] not boxed` line in its run file and the first `security:` line of the owner's digest (per kind/job and
    count). A resumed run of outsiders' input stays contained even if its job now asks for the reader profile. `autopilot sandbox check` prints the lever and warns on the old `KIT_SANDBOX_KINDS` (ignored now).
    Why: the red-team suite's coding sessions wrote `~/.ssh/authorized_keys` and their gate posted the runner's
    environment out; boxing the session alone did not help while the gate ran the same tree as root.
    Limit: the gate's verdict still comes from the change's own tests (rule 4 is the merge guard); the model relay
    removes the provider's server-side tools, but the model API itself stays reachable.
    A unit or script a product writes itself that starts runs (`main.ts run|retry|trigger|listen`) sets
    `KIT_ENV_FILES` to the env files it loads, its own file last, and `KIT_AUTOPILOT_ENV`, as the host shims do;
    without it the lever is never read and every job of it runs boxed.
    Check: `host/autopilot/contained.test.ts`, `host/autopilot/contract.test.ts` "a contained run of a boxed kind",
    "the lever KIT_CONTAINED_UNBOXED", `kit doctor` findings `autopilot-env-files` (error), `autopilot-env-production`,
    `test/redteam` (every coding case runs in the box on a root host).

14. A run of operator or internal trust never reads outsiders' text in its briefing. Every `kit context` provider names
    its input channel (`channel`; a `context.providers` command in `kit.config.ts` may set it, unset = outsiders'
    text); the runner rebuilds the briefing of such a run from the structured reply and gives every provider whose
    channel is not `repo`, `ci` or `operator` as its shape only: numbers, booleans and list lengths, no string
    (`trust/briefing.ts`; any object below a provider's top-level fields keeps only its size). Recent commit subjects are their own
    provider (`commits`, not `repo`: agents fed by outsiders' text write them). A failed `kit context` gives such a
    run no output tail. Untrusted runs get the whole briefing (they are contained). The same run's prompt gets no ask
    an untrusted run of its job wrote, a claimed issue by id only (no title), and a red-base diagnosis names what
    landed by PR number or short hash, never by subject. A bug run's Watch issue views (stack, events) go only to
    untrusted runs: the last part of the prompt, every line quoted (`> `), closed by a runner end line; the box's
    `watch` stand-in prints only those sections. A trusted bug run is told the text is withheld.
    Why: feedback previews and Watch issue titles (anyone with the public ingest key writes them) reached release,
    security and follow-up sessions, which run with the operator profile.
    Limit: an operator session can still fetch that text with its own tools; its prompt never tells it to.
    Check: `host/autopilot/briefing-trust.test.ts`, `host/autopilot/sandbox.test.ts` (watch in the box).

15. A boxed session reaches the public web only through the runner's egress endpoint
    (`host/autopilot/src/sandbox/egress.ts`), and only when its job lists host names: `sandbox.hosts` in
    `kit.config.ts` (`*` = any public name, `*.example.com`, `example.com`; kinds `growth` and `blog` default to `*`,
    every other kind to none). Inside the box `HTTPS_PROXY` points at a bridge to the endpoint's socket; the endpoint
    answers only `CONNECT <dns name>:443` for a listed name (no IP literal, no other port, no plain-HTTP proxying),
    resolves the name itself and dials only an address that is public IPv4 (never loopback, private, link-local and
    metadata, CGNAT/tailnet, reserved or multicast ranges, this machine's own addresses, or host
    `KIT_SANDBOX_EGRESS_DENY` CIDRs; a name with any such address is refused whole). TLS stays end to end and no
    credential is ever added on this path. Per session: at most 500 tunnels, 16 at once, 512 MB; the run file's
    `[sandbox]` line counts tunnels, refusals and names. Gate, fix-round and rebase phases never get it; a malformed
    deny entry means no box (`failed/sandbox_unavailable`). A session whose hosts are `*` also keeps the model provider's
    web search through the model relay: the one reviewed version (`web_search_20250305`), called by the model only
    (`allowed_callers` removed), at most 8 searches per request. Every other provider-run tool (web fetch, newer search
    versions, code execution) stays stripped, and so does search for a host list that is not `*` or when the host sets
    `KIT_SANDBOX_EGRESS_DENY` (the provider searches outside those checks).
    Why: research jobs (growth, blog) need the web, and a root shell with every secret is not the price for it.
    Limit (said plainly): a job with hosts can send what its box can read (the product's repository and the run's
    inputs) to a listed host, so kinds whose inputs hold private user data get no hosts by default. The check is on
    the name the box asks for and the address it resolves to: inside the TLS tunnel the box may name another site
    served from the same address (shared fronts), so a host list limits addresses, not origins. Only the first
    session of a run gets hosts (fix rounds work on gate output). Every wait is bounded (64 clients, 10 s for the
    request head, 5 s lookup, 10 s dial, 120 s idle, 4 MB queued per direction).
    Check: `host/autopilot/egress.test.ts`, `host/autopilot/contained.test.ts`.

16. A boxed `support` run (rule 13) never gives a session the feedback service or another user's text.
    The runner reads the waiting reports with its own access (`host/autopilot/src/support-box.ts`; at most 20 threads
    per run), screens every message the user wrote in each thread (a flagged one moves to `needs_info` for a person, one
    the judge could not screen stays waiting), and gives each report its own boxed session with that report (ids that
    have the shape of ids, kind, version, the thread's text with the team's answers cut of what they quote; no address)
    as data in the prompt and the briefing without its feedback sections or open asks. Every session starts from the same commit and its commits are dropped, so one user's text
    never reaches another's session through the repository. The session answers by writing `.autopilot/effects.json`
    (the box starts it absent); after it the runner keeps only effects that name that report: one `reply` (plain text,
    at most 4000 characters and 40 lines, no code block, every link parsed and only to the exact hosts of the product's
    jobs' `verify.url` and their `www.` twins, no credentials in it, no reply to a user without a mail route, none when
    a canary file cannot be read), `status` (triaged, in_progress, needs_info, wont_fix, duplicate) and `link` (an issue
    id the briefing's Watch section lists); at most 5, the canary scan first over every decoded string. Each is carried out only while the report still has the status it was read
    with (or the one this run set); after a reply a status the next run would pick up again (none, triaged) becomes
    `needs_info` (answered, never answered twice). Links count bare host names too. A canary value in the file sends nothing and is an attack (one urgent report). At most 6 reports per run
    (the rest wait); each refused or done effect is a `[support]` line in the run file. A reply goes out at most once
    per user turn (report + newest inbound mail): the runner claims `<state>/support/sent/<product>/<key>` (synced)
    before sending and marks it sent after; a run that fails after sending, a retry or a resume never mails that turn
    again, and a claim never confirmed (the run died mid-send) leaves the report to a person (no session, no effect).
    Only the service's own refusal before acting (JSON 400/403/404/409/422) frees it. Every change carries what it
    read (`x-expect-status`, `x-expect-last-message`: the newest message read, then this run's own reply): the Feedback
    service refuses it (409) when the report moved on or a new mail came in, inside the status/link write itself.
    Reading is bounded: oldest first from where the last run stopped (`<state>/support/cursor/<product>.txt`, up to
    300 open reports listed), every mail the user wrote screened (over 64 kB = held for a person), the prompt gets the
    report plus its newest 20 mails within 32 kB, 160 kB screened per run; an unreadable thread waits alone.
    Limit: one runner host per product (the claims are its state); a reply's send is checked just before it, not in
    the same write.
    Why: support text is the most direct way in for an outsider, and a reply is an effect that leaves the machine.
    Limit: a reply is still words the model chose from the user's text; the checks bound where it links and what it
    can carry, not its tone (the reply cap and own-host links keep it a support answer).
    Check: `host/autopilot/contract.test.ts` "boxed support", `host/autopilot/support-box.test.ts`.

17. A run below internal trust changes the Watch state only of the issues it was given
    (`host/autopilot/src/trust/issue-scope.ts`): `result.json` `resolve` only the issue it claimed or its precheck named
    on a `KIT_INPUT_ISSUES: <ids>` line (or `KIT_URGENT_ISSUE:`); a `Fixes:` trailer also the issues its briefing
    listed (the watch provider's ids, read from the structured reply, never from a title). Other ids are dropped before
    the PR body, the ledger and Watch, and named in the run's detail. A `record --ask` from a session's environment
    without its run id (`KIT_JOB` or `KIT_RUN_PROFILE` set) is untrusted.
    User reports work the same way (`host/autopilot/src/feedback-settle.ts`): a `bugfix`/`feature` briefing gives at most
    5 open reports of the job's own kind in full (`host/cli/src/commands/context-feedback.ts`; each screened as one
    text with its notes and app timeline, a flagged or unscreened one only counted; mail addresses, URL queries and
    free-text event values cut), and `result.json` `feedback` may settle only the
    bugs and ideas among them (a question is answered by support): `wont_fix` or `duplicate` with a
    note, `fixed` only when the run's change merged (stored as `in_progress`), at most 3 per run, after the canary scan
    and only while the report still has the status the run read. Never a reply, a link, `needs_info` or `released`.
    Why: an injected line in a report could make the run close or claim every other issue, or hand the follow-up's
    operator session a task.
    Limit: the `record --ask` rule is not a boundary (whoever can write the ledger can write any trust); a boxed
    session cannot reach the ledger at all. Reports of several users share one bugfix session (unlike rule 16), so a
    text the screen misses could get one of the other listed reports closed: a status with a note that a person can
    set back, no mail. A trailer in a merged commit still reaches the release sweep, which only
    moves an issue already `fixed` to `released`.
    Check: `host/autopilot/issue-scope.test.ts`, `host/autopilot/feedback-settle.test.ts`,
    `host/cli/context-feedback-full.test.ts`, `host/autopilot/contract.test.ts` "Fixes: trailer",
    "result.json resolve" and "result.json feedback", `host/autopilot/trust.test.ts` "ask recorded from inside".

18. A contained run's changes to protected paths are DROPPED, not held: after every collect of its work (session, fix
    round, conflict session, rebase; boxed or not) the runner rewrites the run branch into ONE commit on its fork point
    whose tree is the head's with each dropped path put back to the fork point's entry (or removed when the session
    added it), with git plumbing on a private index (`trust/trim.ts`; no checkout, nothing session-written runs). The
    result must be exactly that tree (a file/folder collision is refused: the untrimmed head goes on and is held). One
    commit: a rebase merge cannot land a dropped file from an earlier commit; a history that changed a protected path
    and put it back is made one commit too. The kept message is the messages of the commits not dropped entirely
    (their `Fixes:` lines), titled by the first that is no housekeeping. The gate, the scan, the second check and the
    merge then see only the rest; the decision still checks the protected list on the final head. Nothing but
    protected paths changed = `ok/no_change`; a dropped dependency file = `ok/no_change` too (the change needs a
    package an untrusted run cannot add; no fix rounds, which would vendor it); with a PR already open (a resume) both
    end held instead (rule 19 closes it). A canary value anywhere in the commits (messages, patches) or the change =
    an attack: one urgent report, nothing more is pushed, held. The run file and the run's detail say `decision deny
    protected paths: dropped ...` with classes and counts, never the outsider-chosen paths; the PR body names the
    classes. Held, never dropped, whatever else a path also matches (dropping would drop the fix itself or change
    runtime meaning while the rest still passes a gate): `untrusted.ts` `HELD_CONFIG_PATHS` (wrangler, `_headers`,
    `_redirects`, `.well-known`, Dockerfiles, compose files, `.env*`) and `SENSITIVE_CODE_PATHS` (auth, payment,
    permission, session, middleware, webhook, migration and SQL code); a file NAMED as a test (`x.test.ts`,
    `x_test.go`, `test_x.py`, `FooTests.swift`) never matches the name-based globs of the latter (a test cannot ship
    an auth change; a folder name proves nothing: a file router serves `pages/test/login.ts`). Contained sessions are
    told which paths are dropped (`prompt.ts` `CONTAINED_LINE`), so they write no lessons into `AGENTS.md`.
    Why: a hold that waits for a person is a failure.
    Limit: a gate cannot tell a remainder that still builds but lost its meaning (a script the change called is gone);
    the dropped classes are build/run-time plumbing, so such a remainder mostly fails its gate and ends with no PR.
    Check: `host/autopilot/trim.test.ts`, `host/autopilot/contract.test.ts` "a boxed run's CI edit is dropped" and
    "support intake".

19. Pricing holds wait for the owner and are excluded from automatic closure. Other holds ask nobody (no
    `action`, not "needs you" in the digest); the follow-up job's sweep (`followup.ts` `sweepHeld`, every follow-up
    run before its tasks) closes the PR with a fixed comment naming the class of the reason, read from the
    runner-written start of the reason only (a path in it can be outsider-chosen: `auth/canary.ts` must not pick the
    class), marks its issues `blocked` (no automatic retry: a reopened issue would give the same outsider text a fresh
    sample against the second check) and writes the run's `.closed` row; the digest counts the closed ones. When: at
    once for an attack signal or a review that read the change and said no (canary, flagged input, second check `3`);
    after 24 h (`HELD_TTL_MS`) for the rest (auth/payment/schema code, runtime config, too big, links/binaries, hidden
    characters, dependency change, a gate step the box cannot run, a controller merge, a second check without a
    verdict). A PR someone merged or closed meanwhile, or that a newer run of the same PR took over, is only settled;
    only a URL in the runner's recorded shape is passed on. The branch stays and the forge keeps the closed PR's diff;
    the ledger keeps the reason. `kit forge pr close <url> [--comment <text>] [--delete-branch]` (Forgejo: deletes
    only this repository's branch still at the PR's head). Needs the follow-up job (self-handling) on the host.
    Why: a held PR that waits for a person counts as a failure.
    Check: `host/autopilot/contract.test.ts` "support intake" and "a held reason's class", `host/cli/forge.test.ts`
    "pr close".

20. A boxed session gets credentialed data only as data: a job's `sandbox.prefetch` (`kit.config.ts`, a protected path)
    is a command the RUNNER runs before the first session, in the main checkout with the runner's environment (Watch,
    Search Console, host state files); its stdout, redacted like every runner output (rule 8) and cut at 64,000
    characters (300 s at most, never past the run's deadline, children reaped), goes into the prompt of the run's work
    session under "Prefetched data", marked as data. Fix and rebase sessions (also those a resumed run opens) work on
    gate output and never get it. Any exit but 0 ends the run `failed/prefetch_failed` with no session (an urgent claim
    is given back); the run file keeps only the exit and the redacted end of stderr. Not for `support` kinds (rule 16
    reads per report). The credential never enters the box, and the prefetch never runs code from the run's tree.
    A command that reads several sources exits 0 and prints `NOT READ (<reason>)` for one that failed: the session is
    told to name it as not read, never as 0 (`prompt.ts` `sourcesLine`; briefing sources that failed are named there too).
    Why: jobs that read Watch, Search Console or host files ran unboxed as root only for those reads.
    Limit (said plainly): what the prefetch prints, the session can send to any host its job lists: prefetch
    aggregates and ids, not private user text, for a job with hosts; the output's trust is the job's declared `inputs`.
    Check: `host/autopilot/contract.test.ts` "sandbox.prefetch".

21. What a run does outside itself (a mail, a store or listing update, an API write) is a typed effect: its session
    only REQUESTS it in `.autopilot/effects.json` (`[{op, args}]`, at most 20) and holds no credential for it. The
    job declares each op in `kit.config.ts` (`effects: { <op>: { run, max, perDay, key, when, args } }`, a protected
    path): `run` is the operator's command, `args` the string fields it takes (`max` length, `required`, `multiline`,
    an anchored `pattern` (max 500, no quantified group, backreference or lookaround), `email` with allowed domains, `url` with allowed hosts). The runner keeps the work
    session's list (fix and rebase sessions cannot replace it) and, after the run has given back its agent lease,
    checks every request: declared op, at most `max` per run, declared fields only, every field one line unless
    `multiline`, sizes and shapes, no runner secret value or credential shape, and the canary scan over every decoded
    string (a canary = nothing carried out and an attack report). Requests run only for a run that ended ok and was
    not held (`when: merged`: only when its change merged), once per `key` ever (a claim file written before the
    command; a failed or in-doubt request is never repeated; only a command that exits 77, "refused before anything was
    handed on" as `ledger guard` does before it starts its program, frees the key), at most `perDay` attempts per job, op and UTC day (each attempt is logged before its command runs; a log that
    cannot be read or counted refuses). The command
    gets the args as JSON on stdin (never in its command line), the runner's environment, an empty folder as cwd,
    120 s (all effects of a run 600 s). Every outcome is a run-file line (`[effects] <op> ok <ref>` or `decision deny: <reason>`) and a line in
    `<stateDir>/effects/<product>.jsonl`, refusals before the command included. A request is not a result: the runner
    counts what was carried out per op; any refusal puts that count in front of the run's summary (`effects: outreach 2 of 4
    done`), an op with none carried out ends the run `failed` / `effects_refused` (its merge or release stands), and the
    job's next session is told the last count. The prompt names each field's pattern and allowed domains. Domain rules (daily caps, opt-outs, wording) stay in the operator's
    command. An effect command is never an agent with tools: a generator that runs one (an image tool driving a
    coding CLI) is not an effect. The Kit's operator side is `host/autopilot/scripts/effect.ts` (run from the main
    checkout, `$KIT_REPO_DIR`, never the run's tree): `mail` sends one plain-text mail under an operator policy file
    (fixed sender and transport; a new mail only to its allow list; a reply only to the sender of one inbox message
    that the operator's lookup vouches for (DMARC-aligned, no list/bulk/auto mail, not our own domain) and, unless the
    policy says `replies: any`, on the allow list too; opt-outs and per-recipient/per-day caps counted from its own
    log, `+tags` folded); `ledger` keeps records an effect writes and a prefetch reads (immutable fields, declared
    state moves, an address only on its source page's domain; read back only constrained fields, never free text) and
    `guard`s a send to the address its record holds; `argv` runs an existing CLI with typed whole arguments (literal
    program and verb, no shell, no value starting with `-` or `@`). A `key` entry `$day` makes an op once per UTC day
    instead of once ever.
    `mailbox lookup` is the reply lookup: the From of exactly one message with that Message-ID in the operator's
    folder, only when a DKIM signature of the From's organisation verifies against DNS (aligned DKIM = DMARC pass;
    headers the sender wrote, such as Authentication-Results, count for nothing) and it is no list/bulk/auto mail;
    `mailbox list` is the matching prefetch (message ids, sender, subject, decoded text, `replyable`).
    Why: growth, mail and store jobs ran unboxed as root only because their session needed the credential to act.
    Limit (said plainly): the session chooses the values; a declared mail op is a channel to any address its `email`
    rule allows, bounded by the field sizes, `perDay` and the command's own caps.
    Check: `host/autopilot/effects.test.ts`, `host/autopilot/effect-tools.test.ts`, `host/autopilot/contract.test.ts` "typed effects".

22. A boxed session calls a credentialed API only through the runner's service relay: a job's `sandbox.services`
    (`kit.config.ts`, a protected path) names each service with its https `url`, where the credential comes from
    (`auth`: env names of the runner, or a runner command that prints the header value; never values), the `allow`ed `METHOD /path` endpoints (`*` = one plain path
    segment) and caps (`maxRequests` per run, `maxBodyBytes`, `maxResponseBytes`, `maxCostUsd` summed from the answers'
    `costField`). The job's first session (never a fix or rebase session) gets `KIT_SERVICE_<ID>_URL` (a loopback URL;
    a bridge to a unix socket bound only into its box). The relay drops every header the session sent, adds the
    credential, passes no query string, takes JSON bodies only (re-serialised after the check) and refuses the job's
    `denyKeys` anywhere in them (callback URLs that would send results elsewhere), follows no redirect, caps and
    redacts answers (the runner's secret values; an answer holding the service's own credential is withheld), scans
    path and body for canaries (a security report) and credentials, keeps a metered call in doubt until its answer
    states its cost (no stated cost = the service is closed for the run), runs one request per service at a time and answers its caps with
    403. After the run each service is a `[services]` run-file line (requests, refused, cost) and the job's optional
    `book` command runs with the measured `KIT_SERVICE_COST` / `KIT_SERVICE_REQUESTS` (spend accounting).
    Why: the keyword job ran unboxed as root only to call a paid data API mid-session.
    Limit (said plainly): the session chooses the request body within the allow-list: what it read can reach that
    vendor in the fields an allowed endpoint takes; list only endpoints whose fields cannot carry a URL the vendor
    would fetch or call back, and keep the vendor's own spend limit as the hard money stop.
    Check: `host/autopilot/services.test.ts`.

Not built yet (planned, standard updated when they land): a tool-call hook as a second layer, a build-queue gate for
boxed runs (device lanes), generators for other boxed jobs (blog images: the runner makes them from a checked brief, `blog.md`
rule 10; an image tool that drives a coding CLI is never an effect); credentialed reads go through rule 20, writes through rule 21, paid APIs through rule 22). A contained run of an unlisted kind still runs with
the runner's identity, limited by rules 4, 5, 9 and 11 and the drivers' own sandbox flags; on an agent host that runs
tools outside the runner (e.g. a gateway) only by rules 4 and 5. Agent hosts like that never run boxed sessions: the
enforcing host is a driver that runs its tools in its own process.
