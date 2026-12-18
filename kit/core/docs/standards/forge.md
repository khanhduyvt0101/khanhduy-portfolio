# Standard: forge (git hosting)

Applies to every repo of the company (company repo, products, the kit copy) and to the machine that hosts them.
Procedure: skill `kit-forge`. Installer: the company repo's `infra/forgejo` (README there). The kit's own commands
work the same on GitHub (`kit forge` picks the driver from `origin`), so any rule below can be swapped for a recorded
reason (`STACK.md`, Git host row; `.kit/customizations.md`).

1. Source SHOULD live on a self-hosted Forgejo that the company runs on its own host (default), set up early, before
   the first product repo.
   Why: no per-seat price, no outside party that can lock the org, the repos sit next to the machines that gate and
   release them, and one binary with SQLite runs a small team in about 170-320 MB of memory.
   Check: in each repo `bun run kit forge repo info --json` shows `kind` `forgejo` (or the swap is recorded).

2. A public GitHub copy MUST exist only for publishing, as a read-only push mirror from the forge with a stated
   reason: registry provenance that needs GitHub Actions, a package tap, a public listing or issue tracker. Nobody
   pushes to it or merges pull requests there.
   Why: two writable copies drift; a mirror keeps one source of truth and still serves what only GitHub can do.
   Check: `forgejo-ops mirror plan` prints no `add`/`remove`, and every entry of `mirrors.repos` has a `why`.

3. Branch protection of the default branch MUST require commit status `kit/gate-full`, forbid force pushes and
   deletion, and let only the owners and the bot's team merge. Merges are squash merges of a pull request.
   Why: the status is the proof that the full gate passed on that exact commit (`gates.md`); without protection
   requiring it, an agent's merge of an ungated head goes through. The Kit's own merge paths check it too, whatever
   the protection says: `kit forge pr merge` (also with `--no-gate`, which only skips running the gate there) and
   the autopilot runner read `kit/gate-full` back on the exact head and hold the merge when it is missing, red or
   unreadable; a job that merges (`merge: auto|controller`) cannot set `gate: "none"`.
   Check: `bun run kit doctor --json` has no `forge-protection` finding; `bun run kit forge repo protection --json`
   lists `kit/gate-full`. A repo whose gate posts another context sets `forge.requiredStatus` in `kit.config.ts`.

4. Automation MUST use a bot account with a scoped token (repository and issue write, organization and user read),
   stored in the secret store and given to processes as a git credential or `KIT_FORGE_TOKEN`; never a person's
   token, never the admin token. Tokens are rotated by script, never printed.
   Why: a leaked bot token can push code but not change settings, add users or read other orgs.
   Check: `bun run kit forge auth --json` answers as the bot; `forgejo-ops rotate-token bot` stores a new one.

5. People MUST sign in with two-factor (TOTP or a passkey), behind an access layer for the web UI or on the private
   network only. Registration is off, repos are private by default and viewing needs a login. git over SSH listens
   on a private-network address only.
   Why: the forge holds every secret-adjacent thing the company has (deploy scripts, history, issues).
   Check: `forgejo-ops 2fa-audit` exits 0; the forge's ports are closed on the public address.

6. Forge CI runners SHOULD NOT be used. Gates run from code on the company's machines (hooks, `kit gate`, the build
   queue) and the forge only receives the verdict as `kit/gate-full`. Add runners only for outside contributors
   whose pull requests need a forge-side run; the kit repo ships an optional template for that
   (`host/forge-ci/gate.yml`, never copied into a product).
   Why: measured, a runner calling the same gate added about 2-3 s per run and no speed, but a second scheduler and
   secret store on every build host to maintain, and workflows agents write that run unreviewed.
   Check: Actions are off in the forge config (`infra/forgejo/app.ini.tmpl`).

7. The forge MUST be backed up nightly to an encrypted copy off the host, monitored, and restored in a drill at least
   monthly and after any backup change.
   Why: losing the forge loses the source, the issues and the release history at once; an untested backup is a
   guess (`host-operations.md` rule 7).
   Check: watch cron monitor `forgejo-backup` is ok; the last `forgejo-backup drill` passed within a month.

8. The forge MUST be installed and changed only from the company repo (`infra/forgejo/install.sh`, `--check` clean),
   with the official binary verified by checksum and the release signing key, pinned to an LTS version.
   Why: a hand-edited config or an unverified binary is invisible drift on the machine that holds all the code.
   Check: `infra/forgejo/install.sh --check` prints `forgejo: no drift`.

9. A repo moves from another host one at a time: freeze pushes there, import with history, issues, pull requests and
   releases, verify that every branch and tag points at the same commit, then switch remotes, protection and
   automation, and keep the old copy archived (private, read-only) until the owner deletes it.
   Why: a half-moved repo takes pushes in two places; an import that only returned success can miss refs.
   Check: `forgejo-ops verify <repo>` prints `all_ref_shas_equal: true`; skill `kit-forge`, "Cut over one repo".
