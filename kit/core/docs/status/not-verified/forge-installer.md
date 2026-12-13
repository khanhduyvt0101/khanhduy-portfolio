# Forge installer (`infra/forgejo`) and the `kit doctor` forge check

The company forge template was ported from a Forgejo instance that runs in production for the kit's authors
(Forgejo 15 LTS, SQLite, capped unit in the work tier, Actions off, nightly dump shipped encrypted off the host, a
restore drill of the shipped copy that matched every repo's refs, branch protection requiring `kit/gate-full`,
GitHub push mirrors for publishing only). What the kit's own tests prove: `render.py` keeps installed secrets and
renders the site config; `install.sh --render` then `--check` is clean and reports drift by file and key name only;
`forgejo-ops protect | mirror` against a fake API (additive protection, the bot can still merge, no token printed);
`2fa-audit`; the `kit doctor` check and both drivers' branch-protection read against fakes.

Not run from the template itself: a real `install.sh` on a fresh host (binary download, checksum and GPG check,
user, systemd units, health wait, watch monitors), `forgejo-backup` against a live instance (dump, ship, drill),
and `forgejo-ops migrate | verify | user-add | rotate-token` against a real Forgejo and GitHub. Run live (read only):
`kit forge repo protection` and the `kit doctor` forge check from a scratch product whose origin was a real Forgejo
repo (write-scoped bot token) and a real GitHub repo; both reported the missing `kit/gate-full` requirement, and
`--offline` skipped the check.
