# `kit forge` on a live Forgejo and on GitHub

Forgejo 15 (self-hosted trial instance, 2026-12-09): `core/cli/forge-live.test.ts` with a throwaway org and private
repo (squash-only), a bot user with write access: the runner's own `openPr` / `mergePr` with the default `kit forge`
commands opened the PR, a bugfix `--rebase` merge was refused as `merge-style-not-allowed` and fell back to squash
(subject `<title> (#1)`, head branch deleted, merged commit read back), `head-moved` refused a pinned merge, commit
statuses set/get, `pr list --head`, `pr view`, `release create` with notes and an asset, `repo info`, `auth`,
`--repo` without a checkout; org and repo deleted after. GitHub: `repo info`, `pr list --state merged`, `pr view`,
`status get`, `auth` read from the kit's own repo through the GitHub CLI; `pr create` / `pr merge` keep the former
command lines (unit test against a recorded `gh`). Not run: Gitea (same API family, untested), a GitHub `pr merge` or
`release create` through `kit forge` on a real repo, a product autopilot night on a Forgejo origin.
