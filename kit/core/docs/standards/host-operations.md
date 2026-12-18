# Standard: host operations

Applies to every machine that runs production of one or more products next to agents, builds or staging (one VPS
is the common case). Machine choice: `hosts.md`. Procedure: the `kit-host-ops` skill. Templates: the platform repo's
`infra/host-runner/` and `infra/host-resources/`.

1. Every file installed on a host (unit, timer, script, compose file, proxy config, scheduler shim) MUST come from a
   repo: the product's repo for that product's processes, the platform repo for what is shared. Each has one install
   script that is idempotent, restarts nothing it does not have to, and has `--check` that prints every difference
   and exits non-zero on any. Generated files say so in their first line.
   Why: hand-edited host files are lost on the next host, drift silently, and agents cannot review or roll them back.
   Check: `<install> --check` of every installer prints nothing; a file under the system unit and binary directories
   that no installer lists is a finding. The installers the kit ships for its own services add `uninstall` and fixed
   exit codes: `service-installers.md`.
   Production code MUST run from an immutable release dir of one commit (`/opt/<id>/releases/<sha>` + `current`,
   header `installed from <repo>@<sha>`), never from a git checkout, agent worktree, work dir or scratch: installers
   use `host/host-tools/host-release` (`install`, `render`, `link`). Why: a branch switch, a dirty edit or a
   worktree sweep in an agent's checkout changed or stopped production. Check: `host-release paths` (part of the
   host-tools `--check`) lists no unit, PATH tool or compose project resolving into such a dir.

2. Production MUST run in a protected tier: one parent slice with priority CPU/IO weight, reserved memory and no swap,
   and one child slice per product (`prod-<product id>`) with a reserved minimum and a hard maximum. Every production
   process of the product (units, containers, helper timers) runs in it.
   Why: an agent build or a staging stack that eats memory must not take production down with it.
   Check: each production unit shows `Slice=prod-<id>.slice`, each production container its `cgroup_parent`.

3. Everything else MUST run in the capped work tier, in a named child: `work-release` (releases, scheduled
   publishing), `work-staging` (every preview stack), `work-autopilot` (runner jobs and listeners), `work-heavy`
   (native builds, renders). The out-of-memory killer acts on work first.
   Why: caps on non-production work are what make the production reservation real.
   Check: no product process outside `prod-*` or `work-*` slices, except the agent host itself.

4. Each production slice MUST be watched: memory near its maximum raises the product's alert, before the kernel
   kills anything.
   Why: a hard cap without an alert turns a slow leak into an outage.
   Check: one health check-in per production slice exists in watch and is not `missed`.

5. Preview (staging) MUST be a separate stack with its own stores and credentials, never production data, and runs in
   `work-staging`. A product that other products use (it `provides` something in `fleet.json`) keeps its production
   instance for consumers only: its own autopilot, development and tests use preview or throwaway data, and refuse a
   production data path or endpoint by code, not by convention.
   Why: a dev run against a shared production tool breaks every consumer at once.
   Check: `bun run kit doctor` has no `env-store-shared` or `foreign-nonprod` finding; the product's tests and dev
   commands fail when pointed at the production data path.

6. A production restart of a shared tool MUST go through its release command, which takes the product's release lock
   and waits for the tool's quiet window (no consumer job in flight or due within a few minutes).
   Why: a restart in the middle of a consumer's run fails that run with no retry.
   Check: the release command calls the quiet check; nothing else restarts the production unit.

7. Every product with state outside its hosting provider MUST have a scheduled backup whose last step hands the file
   to the company's off-machine store through ONE command of the platform repo (`<store> ship <dir> --product <id>
   --kind <kind> --keep-local <n>`: store once, verify the stored checksum, then prune local copies), plus a written
   restore test. The kit does not ship the store; the platform repo names it, and the same command seals a file the
   job encrypts itself (`<store> seal <file>` from stdin: the pinned age of `crypto.md` rule 3).
   Why: backups on the same disk die with the disk, and per-product upload scripts each fail differently.
   Check: the backup unit's last command is the ship command; its watch check-in is green; the restore test ran.
   A host whose data must survive the host itself (deletion, compromise, account lock) also pushes every durable
   store hourly into an append-only vault on another machine (`host/host-tools/vault-push`: SQLite `.backup`,
   dumps, files; retention and checks run on the vault machine, never from the host), and drills a restore per wave.
   The vault also holds each app's live release (a `releases` store: release dirs + the exact running images), so a
   restore on another machine runs the same bits without a rebuild, and the machine named as emergency host keeps a
   read-only secrets copy whose list is generated from the fleet and vault configs (`host/host-tools/secrets-mirror`,
   `--check` clean). Images carry their release id (`/app/RELEASE` from build arg `APP_RELEASE`, no git needed).

8. Every timer a product relies on MUST report a watch check-in per run (wrap the command or send the check-in), so a
   job that stops firing alerts once.
   Why: a silent timer is found only when its output is missed.
   Check: `watch` lists one cron monitor per timer, none `missed`.

9. Autopilot entries reach the host's scheduler only through the host runner (`infra/host-runner`): generated from
   `autopilot schedule --json`, one bounded unit per run in `work-autopilot`, the runner checkout fast-forwarded
   before each run. Every product's report sink is the same host command (the owner's router), never a per-product
   sender.
   Why: hand-typed scheduler entries drift from the repo, and per-product senders bypass the owner's report rules.
   Check: `kit-fleet check` prints `no drift`; every `kit.config.ts` names the same report sink command.
   With fleet lanes (`lanes` in the host config) the scheduler holds 8 fleet jobs; a product moves lane by lane only
   through `kit-fleet migrate` (shadow, then cut-over after a clean shadow diff); old jobs stay paused 7 days, then
   `kit-fleet purge-old` deletes them. The agent host restarts only through `kit-gateway-guard` (no run in flight).
   Kit revisions on the host: the runner, `kit` CLI, gates and rollout run from an installed revision
   `/opt/kit/releases/<sha>` (host tool `kit-release`, one install per revision, no global `current`), never from a
   mutable shared install. A product runs the revision it pins (`kit.commit` of `.kit/manifest.json`) once the host
   config marks it `runner: "pinned"`; the fleet ticks run `lanes.kitSha`. The pin is resolved at each start and
   carried as `KIT_PIN` through the CLI, gates (an offloaded gate too) and rollout; a missing, malformed, uninstalled
   or mismatched pin MUST stop the job (exit 78), never fall back. Revisions in use, in flight and the previous one stay
   installed (`kit-release prune` keeps them), so a revert is a pin change after the running job drained. Every
   pinned revision MUST also be installed on each build machine a gate offloads to (`kit-release peers`, timer
   `kit-release-upkeep`; the machine sets `KIT_RELEASES_DIR` when its releases live elsewhere), and pruning MUST keep
   every revision a product or the fleet ticks pin plus the previous one.
   Why: one bad revision in a shared install breaks every product at once; pins give staged adoption and per-product
   revert. Check: `kit-release check --repo <checkout>` exits 0 for every pinned product; `kit-fleet check` no drift.

10. Hosted AI models (text, image, speech, embeddings) MUST be checked weekly against the vendor's retirement dates: a
    job in the platform repo lists every model any product called in the last two weeks, read from the vendor's own
    usage metrics (not only a code grep: scripts and one-off tools call models too), and reports each one whose
    retirement date is 60 days away or less, silent otherwise. Migrate to the vendor's named replacement while keeping
    the prompt, output format or schema, token limits and audio/image settings; an embedding model change ships with
    a re-index and dual read (old and new vectors) until the new index is complete, never a silent switch.
    Why: retired models answer 404 on a fixed date, and the vendor's notice can arrive weeks late or name a successor
    that the API the product uses does not serve yet.
    Check: the job's last run is under 8 days old and has no unreported finding; a successor is proven with one real
    call on the product's exact API and endpoint before the switch.

11. A host that serves production SHOULD run the kit's `host-security` module (`services/host-security`): firewall for
    host sockets (observe first, then default deny; Docker-published ports are listed by `--check`, not filtered),
    SSH keys only with hybrid post-quantum key exchange, unattended security upgrades, pinned scanners and age
    (post-quantum backups, `standards/crypto.md`), and a daily CVE scan of the running container images and the
    host's packages (High/Critical with a fix reach the owner's digest once, through the host owner's `security`
    job). A firewall or sshd change is undone after
    `firewall.revertMin` minutes unless `confirm` runs after a NEW ssh session worked.
    Why: one wrong rule on the only production host locks everyone out; an undo that needs nobody is the safety net.
    Check: `install.sh --check` exits 0; `install.sh pq-check` names every connection's key exchange and each
    backup's recipients.

12. Host logic another company could use (a renderer, a sync, a guard, a scanner, a policy applied to every zone or
    product) MUST live in the kit (a module, a template or a kit command) and the platform repo MUST install it from a
    kit checkout with only its own values (site config, secret store paths, product ids, times). The platform repo
    keeps company-only tools and config, each listed with its reason in one allowlist its gate checks.
    Why: logic built first in one company's host repo never reaches the other hosts and drifts from the kit's own
    copy; a fix then lands twice or not at all.
    Check: the platform gate fails on a new executable under `infra/` that is neither a kit-installed wrapper nor in
    the allowlist; `install.sh --check` of the wrapper calls the kit command's own check. Small host guards and upkeep
    tools go in `host/host-tools` (one directory per tool, picked in the site config).
13. Every unit of work on an agent host MUST have a budget and an owner (`stalls.md`); the host runs the kit's
    `kit-stuck` watchdog and one scheduled lead job gated by `kit-stuck lead-gate`.
