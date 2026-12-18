---
name: kit-forge
description: Use when setting up or moving git hosting. Forgejo first.
---

# kit-forge

Set up the company's own git forge (Forgejo), move repos onto it from GitHub one at a time, and keep it protected,
mirrored and backed up. Rules: `kit/core/docs/standards/forge.md` (`docs/standards/forge.md` in a kit checkout).
Installer: the company repo's `infra/forgejo/` (README there). GitHub stays supported: `kit forge` drives either, and
the swap is a line in `STACK.md` terms ("Git host"), not a fork of the kit.

Forgejo's own commands and settings change between versions: read the installed version's docs before you add an
`app.ini` key or call an API route the scripts here do not already use. Never print a token or password; give tokens
to processes through the secret store's run command or a git credential, never on a command line.

## Set up (new company: right after the company repo exists, before the first product)

1. Ask once (human checklist, skill `kit-bootstrap`): the forge hostname (`git.<company domain>`), how people reach
   the web UI (a tunnel or proxy with an access layer in front, or the private network only), the private network
   address for git over SSH and host tools, where nightly backups go (an encrypted store off this host), the first
   owner's email. Everything else has a default.
2. Machine: the always-on company host (skill `kit-hosts`); the work tier exists (`infra/host-resources`). The
   forge is not production: it runs in `work.slice` with a memory cap.
3. In the company repo: copy `infra/forgejo/forgejo.example.json` to `forgejo.json` and fill it in (README
   "Files"). Put `python3 -B infra/forgejo/test_forgejo.py` into the company repo's gate. Branch, gate, merge.
4. On the host from the main checkout: `sudo infra/forgejo/install.sh install`, then `infra/forgejo/install.sh --check`
   until it prints `forgejo: no drift` (it fails while `backup.ship` or `watch.project` is empty: fix, do not skip).
   Point the tunnel or proxy at `127.0.0.1:<http_port>`; let `/api/healthz` bypass the access layer.
5. Accounts: create the org (named in `forgejo.json`), its team `automation` with write on all repos (and allowed to
   create repos), the admin and bot accounts, their tokens into the secret store (`forgejo-ops rotate-token admin`,
   then `bot`), the bot into `automation`. The first owner: `forgejo-ops user-add --username <u> --email <e>
   --admin`; tell them to turn on two-factor at first login, then `forgejo-ops 2fa-audit` exits 0.
6. Wire the machines: the bot token as the git credential for the forge URL for the users that run gates, the
   autopilot runner and the fleet sync (or `KIT_FORGE_TOKEN` in their env); SSH keys of build machines on the bot
   (admin API when the bot token lacks the user scope). Check from a product checkout: `bun run kit forge auth
   --json` answers.
7. Backups: start the `forgejo-backup` service once through the init system (not the script by hand: that keeps
   the watch check-in), confirm the copy arrived
   off the host, then fetch it back and run the restore drill (README "Backup and restore"). Done only when the
   drill passed; put a monthly drill on the ops calendar.
8. New repos are created on the forge in the org from now on (`kit init` then push to
   `https://<forge>/<org>/<repo>.git` or the SSH URL); a GitHub repo only as a publish mirror (step "Mirrors").

## Move repos from GitHub (one at a time)

Order: small repos first, then the company repo, then products, the busiest product last, the kit copy when every
product runs from the forge. For each repo:

1. Quiet: host load low, no autopilot run or release of this repo in progress, nobody mid-PR. Freeze pushes to the
   GitHub repo (tell people; pause its jobs with the runner's pause file, or in the scheduler only together with
   their watch monitors, e.g. `kit-fleet pause <product>` / `resume`: a job paused behind watch's back is `missed`).
2. Import: `forgejo-ops migrate <repo>` (issues, pull requests, releases, labels, milestones, wiki), then
   `forgejo-ops verify <repo>` must print `all_ref_shas_equal: true`. A success code from the import alone proves
   nothing. The importer is bound by GitHub's API (about 1 s per issue or PR): plan big repos.
3. Protection: once the repo's gate posts `kit/gate-full` (this kit's `kit gate full`, or the runner posting it),
   `forgejo-ops protect <repo>` (exit 0 = the context is required and the bot can merge). A repo whose own check
   posts nothing yet stays unprotected until it does, or merges stop.
4. Publish needs only: `mirrors.repos` entry with its `why`, `forgejo-ops mirror apply`, push one commit and see it
   on GitHub. The GitHub repo becomes read-only (no direct pushes, no PRs).
5. Switch every consumer of the URL: the fleet entry's repo URL in `fleet.json`, `origin` of every clone (dev
   machines, runner checkouts, build machines), host scripts and package manifests that clone or pin the repo (git
   submodules, package managers' git URLs, build scripts). Check: each clone reads `origin`, and
   `bun run kit forge repo info --json` shows `forgejo`.
6. Smoke: open and squash-merge a tiny real change through `bun run kit forge pr create` / `kit forge pr merge`
   (hooks on: a real one-line change, never an empty commit pushed past the hooks); dry-run one autopilot job of the
   repo; `bun run kit doctor --json` shows no `forge-*` finding.
7. Archive the GitHub repo (private, read-only) unless it is a publish mirror; the owner deletes it after about 30
   days.

## Mirrors

Only for what needs GitHub: registry provenance that requires GitHub Actions, a package tap, a public listing or issue
tracker. The mirror token is a fine-grained GitHub token limited to the mirrored repos (contents and workflows write);
the owner creates it (identity item). `forgejo-ops mirror plan` before `apply`; `list` shows the last sync and error.
A release that must appear on GitHub pushes to the forge and waits until the mirror has the tag.

## Protection and merges

- Required context `kit/gate-full` on the default branch; squash merges. `bun run kit doctor --json` warns
  (`forge-protection`) when it is missing; `bun run kit forge repo protection --json` shows what is required.
- Merge by hand on a protected repo: `bun run kit gate full` on the pushed head (posts the status), or `kit forge pr
  merge` (publishes the recorded verdict; with none, runs `kit gate full` there when the checkout is cleanly at the
  head; `--no-gate` skips only that run: the merge still needs `kit/gate-full` success on the head); read it with `kit forge status get <sha> --context kit/gate-full`; a tagger or release
  script calls `kit forge status require <sha>` (exit 5 unless `kit/gate-full` is success on that commit). A refusal for a
  missing/red required status is error `status-checks-missing` (exit 5), never a merge-style problem.
- No forge CI runners (standard rule 6). The optional template is `host/forge-ci/gate.yml` in the kit repo.

## Pitfalls

- An import script that rewrites a repo's whole protection rule drops `kit/gate-full`: re-run `forgejo-ops protect`.
- A write-scoped bot token cannot list protection rules (repo admin only); `kit forge repo protection` reads the
  branch instead and works with it.
- Forgejo has no commit-status webhook event: poll statuses, do not wait for a hook.
- A gate step that rewrites tracked files (generated types) no longer blocks the status of the next run on the same
  head; the gate names those files once: commit them when they differ from the commit.
- Restores use the database snapshot inside the dump, not its SQL file (the host's sqlite3 may be too old for it).
- `producer | grep -q` under `pipefail` fails at random (SIGPIPE): use `grep ... >/dev/null`.
- SSH remotes with a port need the `ssh://git@host:port/org/repo.git` form; the short `git@host:path` form cannot
  carry a port.
- A tunnel caps request size: push large repos over SSH on the private network.

## Done when

- `infra/forgejo/install.sh --check` prints `forgejo: no drift`; the uptime and backup monitors are green; a restore
  drill passed this month; `forgejo-ops 2fa-audit` exits 0.
- Every moved repo: `verify` equal, protection requires `kit/gate-full`, consumers switched, `kit doctor` clean of
  `forge-*` findings, GitHub copy archived or a listed mirror.
