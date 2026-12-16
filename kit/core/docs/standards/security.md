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
   Check: `core/autopilot/trust.test.ts`, `core/autopilot/contract.test.ts` "a flagged report opens no session".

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
   Anything else leaves the PR open with the reason (`held: decision deny merge: ...`) and one line in the daily
   digest. A change made outside the runner from outsiders' text gets the same decision from
   `autopilot decide --head <sha>` (exit 0 = may merge, 3 = held, 75 = no verdict yet): the live-chat learned-answers
   docs PR is one (only `docs/support.md`, no code, command or link to a host the docs do not name yet;
   `support-chat-learned`, decided by the host's Kit checkout; a held answer is never served by the chat again). A
   failing, erroring or timed-out second check holds (fail closed). A review whose box or session failed (twice) gives
   no verdict: the PR waits and the run is resumed by `autopilot retry` like a gate without a verdict (`gate_queue`). A
   canary value anywhere in a diff is an attack: one urgent report.
   Why: injected text must not reach CI, hooks, deploy, secrets, dependencies, agent instructions or auth code, and a
   merged change runs at every later gate and release with the runner's credentials.
   Limit (said plainly): app code and its tests are not on the list (they run at the gate and the release like the
   rest of the app); the second check reads them, and it is defence in depth, not a proof: a diff that steered the
   writer may steer a reviewer. A merged change is internal for later runs, never operator.
   Check: `core/autopilot/trust.test.ts` "a contained change merges only clean", `core/autopilot/review.test.ts`,
   `core/autopilot/contract.test.ts` "a reader box reviews the diff".

5. A follow-up task inherits the trust of the run it comes from (lineage). A tainted ask never gets the operator
   session (host permissions, secrets): it goes to the digest. A tainted failure gets one plain re-run of its own job.
   Only internal or operator tasks (and a person's `record --ask`) get the operator session.
   Why: an ask written by a run that read a user's report is that user's text one step removed.
   Check: `core/autopilot/trust.test.ts` "follow-up lineage".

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
   Check: `core/autopilot/agent-hosts/drivers.test.ts` "a tool's env dump never reaches the run output".
9. In a run below operator trust, everything the runner starts inside the run's worktree (the gate and its fix rounds,
   git hooks of its commits and pushes, installs) gets the allow-listed environment only (`trust/env.ts` `TREE_ENV`
   plus `autopilot.security.treeEnv`; no token, no proxy login), never posts a forge status itself, and a full
   verdict must cover the change. Commands that need credentials (PR open and merge, gate status, preflight, second
   check, briefing) run from the main checkout, never inside the worktree, and the runner writes their input files
   (PR body, diff) to private files, not into the worktree. This holds until the change is decided clean (rule 4) and
   merged; its release then runs with the runner's environment as before. A product's own `pr.open`/`pr.merge`
   command therefore names the branch or URL (`{branch}`, `{url}`), never the current one.
   Why: the red-team suite's gate ran the session's test script with the runner's whole environment and sent it out.
   Limit: on a root runner the same script can still read files and other processes' environments; the OS sandbox
   closes that.
   Check: `core/autopilot/contract.test.ts` "an untrusted run's gate and hooks never see the runner's secrets".

10. A `reader` session runs only in the runner's OS sandbox (`core/autopilot/src/sandbox/`): one transient systemd unit
   per session with a fresh non-root uid (DynamicUser), an empty root with only the system dirs, a few `/etc` files,
   the agent programs, the Kit's drivers and host `KIT_SANDBOX_BINDS` mounted read-only, a standalone read-only copy of
   the worktree's commit at the worktree's path (only `.autopilot/` writable), its own network namespace with loopback
   only, and none of the runner's environment. The model is reached through the runner's relay (host
   `KIT_SANDBOX_RELAY`, a 0600 JSON file `{upstream, headers, allow?, env?, models?, serverTools?, maxOutputTokens?,
   maxRequests?, maxBodyBytes?, maxRunRequests?, maxRunBodyBytes?}`): it drops what the session sends as a
   credential, adds the file's headers, passes only the exact model endpoints, refuses models outside `models`,
   removes provider-run tools (web search/fetch, code execution), `mcp_servers` and their beta flags, and caps the
   session and the run. A boxed session's quota stop needs the session to fail AND its relay to see the upstream say
   the quota is used up (or end on a 429): it pauses only boxed sessions on that credential
   (`<state>/QUOTA.relay-<id>`) until the upstream's reset time; a box's own output never pauses anything. The agent is the enforcing host `agent.contained` / host `KIT_AGENT_CONTAINED` (a Claude Code or Codex
   driver; research: `KIT_RESEARCH_AGENT` first). Only `answer.json`, `result.json` and `usage.json` come back, as
   regular files, never through a link. No enforcing host = `skipped/no_contained_host`; a box that cannot start or
   fails its checks inside (uid 0, a secret path readable, a writable tree, a network device besides loopback) =
   `failed/sandbox_unavailable`; never an unboxed session. The runner must be root on a systemd host to start boxes:
   on a non-root runner every reader session ends `sandbox_unavailable`. A boxed session's run detail ends with
   `[sandbox] session ran in unit kit-box-...`.
   Why: text an outsider wrote must not reach a shell that can read the host's secrets or the network.
   Check: `core/autopilot/sandbox.test.ts`, `test/redteam` (research cases run in the box on a root host).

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
    Check: `core/autopilot/contract.test.ts` "an untrusted session's git traps never run in the runner's git",
    `core/autopilot/trust.test.ts` "git guard".

12. A merge lands exactly the commit the merge decision was made for. The runner passes that sha to the merge command
    (`{head}` in `autopilot.pr.merge`, default `kit forge pr merge ... --head-sha {head}`; also `KIT_PR_HEAD` in its
    environment); the forge refuses the merge when the pull request's head moved. A product's own merge command
    without `{head}` gets the branch on the forge compared with the decided head first: another head is never merged.
    Why: a push to the PR branch between the decision and the merge would otherwise merge an undecided change.
    Check: `core/autopilot/contract.test.ts` "the merge is bound to the decided head".

13. A `contained` run of a kind the host boxes (host `KIT_SANDBOX_KINDS`: kinds, or `*` for all) runs everything that
    executes what its session wrote in the OS sandbox of rule 10, one fresh unit per phase: the session and each fix
    round (the enforcing host, model through the relay), the gate (`kit gate` in the box: no network, so no build
    queue; the base's own `kit/` bound over the copy; the verdict for that commit only), a rebase onto a moved base.
    Each unit gets a new standalone copy of the tree at an exact commit of the runner's own repository, writable at
    the worktree's path, plus the base worktree's dependencies (bun's `node_modules/.bun` store bound read-only, the
    rest of each `node_modules` copied, never chowned; a folder bound read-only is given read for others, as a
    runner under umask 077 made it 0700). What a phase committed (the runner commits what it left, in the
    box) leaves as one git bundle; the runner fetches it into its own repository (fsck on, no tags, quarantine ref),
    refuses anything not built on the phase's base, and moves the run branch. The host worktree stays on the base: the
    runner never checks out, hooks or runs a session-written file outside a box. It pushes the exact commit
    (`<sha>:refs/heads/<branch>`, lease on what it pushed before), posts `kit/gate-full` from the in-box verdict,
    and merges by rule 12. The gate in the box has no scanners: before the merge the runner runs the gate's secret
    scan (`core/gates/src/security/gate-check.ts`) itself over the change's commits from its own checkout, strict (no
    cache, inline `gitleaks:allow` ignored, the base's allowlists, an empty report or a scan that cannot finish
    holds). The lockfile and dependency
    checks need a dependency change, which a boxed run cannot merge (held below; other ecosystems' manifests are
    protected paths). Held on its PR (`held: decision deny merge: ...`): a dependency change (no network to
    install), gate steps the box cannot run (`needsHost`, e.g. device lanes), a `merge: controller` job (its release
    command would run the unmerged change with the runner's credentials). A gate step that fails on the base too in a
    box ends the run `failed/base_red` (no fix rounds). A listed kind with no enforcing host =
    `skipped/no_contained_host`; a box that cannot start = `failed/sandbox_unavailable`; never an unboxed session.
    Unlisted kinds keep the path of rules 9 and 11 (transition; `autopilot sandbox check` prints the list).
    Why: the red-team suite's coding sessions wrote `~/.ssh/authorized_keys` and their gate posted the runner's
    environment out; boxing the session alone did not help while the gate ran the same tree as root.
    Limit: the gate's verdict still comes from the change's own tests (rule 4 is the merge guard); the model relay
    removes the provider's server-side tools, but the model API itself stays reachable.
    Check: `core/autopilot/contained.test.ts`, `core/autopilot/contract.test.ts` "a contained run of a boxed kind",
    `test/redteam` (every coding case runs in the box on a root host).

14. A run of operator or internal trust never reads outsiders' text in its briefing. Every `kit context` provider names
    its input channel (`channel`; a `context.providers` command in `kit.config.ts` may set it, unset = outsiders'
    text); the runner rebuilds the briefing of such a run from the structured reply and gives every provider whose
    channel is not `repo`, `ci` or `operator` as its shape only: numbers, booleans and list lengths, no string
    (`trust/briefing.ts`; any object below a provider's top-level fields keeps only its size). Recent commit subjects are their own
    provider (`commits`, not `repo`: agents fed by outsiders' text write them). A failed `kit context` gives such a
    run no output tail. Untrusted runs get the whole briefing (they are contained). The same run's prompt gets no ask
    an untrusted run of its job wrote, a claimed issue by id only (no title), and a red-base diagnosis names what
    landed by PR number or short hash, never by subject.
    Why: feedback previews and Watch issue titles (anyone with the public ingest key writes them) reached release,
    security and follow-up sessions, which run with the operator profile.
    Limit: an operator session can still fetch that text with its own tools; its prompt never tells it to.
    Check: `core/autopilot/briefing-trust.test.ts`.

15. A boxed session reaches the public web only through the runner's egress endpoint
    (`core/autopilot/src/sandbox/egress.ts`), and only when its job lists host names: `sandbox.hosts` in
    `kit.config.ts` (`*` = any public name, `*.example.com`, `example.com`; kinds `growth` and `blog` default to `*`,
    every other kind to none). Inside the box `HTTPS_PROXY` points at a bridge to the endpoint's socket; the endpoint
    answers only `CONNECT <dns name>:443` for a listed name (no IP literal, no other port, no plain-HTTP proxying),
    resolves the name itself and dials only an address that is public IPv4 (never loopback, private, link-local and
    metadata, CGNAT/tailnet, reserved or multicast ranges, this machine's own addresses, or host
    `KIT_SANDBOX_EGRESS_DENY` CIDRs; a name with any such address is refused whole). TLS stays end to end and no
    credential is ever added on this path. Per session: at most 500 tunnels, 16 at once, 512 MB; the run file's
    `[sandbox]` line counts tunnels, refusals and names. Gate, fix-round and rebase phases never get it; a malformed
    deny entry means no box (`failed/sandbox_unavailable`).
    Why: research jobs (growth, blog) need the web, and a root shell with every secret is not the price for it.
    Limit (said plainly): a job with hosts can send what its box can read (the product's repository and the run's
    inputs) to a listed host, so kinds whose inputs hold private user data get no hosts by default. The check is on
    the name the box asks for and the address it resolves to: inside the TLS tunnel the box may name another site
    served from the same address (shared fronts), so a host list limits addresses, not origins. Only the first
    session of a run gets hosts (fix rounds work on gate output). Every wait is bounded (64 clients, 10 s for the
    request head, 5 s lookup, 10 s dial, 120 s idle, 4 MB queued per direction).
    Check: `core/autopilot/egress.test.ts`, `core/autopilot/contained.test.ts`.

16. A boxed `support` run (rule 13) never gives a session the feedback service or another user's text.
    The runner reads the waiting reports with its own access (`core/autopilot/src/support-box.ts`; at most 20 threads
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
    (the rest wait); each refused or done effect is a `[support]` line in the run file.
    Why: support text is the most direct way in for an outsider, and a reply is an effect that leaves the machine.
    Limit: a reply is still words the model chose from the user's text; the checks bound where it links and what it
    can carry, not its tone (the reply cap and own-host links keep it a support answer).
    Check: `core/autopilot/contract.test.ts` "boxed support", `core/autopilot/support-box.test.ts`.

Not built yet (planned, standard updated when they land): a tool-call hook as a second layer, a build-queue gate for
boxed runs (device lanes), credentialed data APIs for boxed jobs (keywords, insights, blog images stay unlisted until
then). A contained run of an unlisted kind still runs with
the runner's identity, limited by rules 4, 5, 9 and 11 and the drivers' own sandbox flags; on an agent host that runs
tools outside the runner (e.g. a gateway) only by rules 4 and 5. Agent hosts like that never run boxed sessions: the
enforcing host is a driver that runs its tools in its own process.
