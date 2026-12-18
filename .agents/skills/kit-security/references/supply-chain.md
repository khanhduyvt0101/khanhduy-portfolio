# Supply chain (app-security rows 30-35, images row 37)

- `bunfig.toml` at the repo root: `[install] minimumReleaseAge = 259200` (3 days, the same number as the daily CVE
  job's hold). The CVE job passes the exact approved fix as an exclude for that one install
  (`--minimum-release-age-excludes=<pkg>`), never a wider one.
- Root `package.json` `trustedDependencies`: explicit list, empty when nothing needs an install script. Adding an
  entry: name the package's install step and why it is needed in the PR; `kit doctor` reports a new entry.
- How repos get them: `kit update` (the nightly fleet sync) seeds `bunfig.toml` and `renovate.json` when the repo has
  none and writes `trustedDependencies: []` when the key is missing (template `.kit/managed.json` `seed` and
  `jsonDefaults`). It never replaces a repo's own file or list. A repo with its own `bunfig.toml` but no cooldown
  gets the `bunfig-cooldown-missing` finding: add the `[install]` line by hand (TOML has one `[install]` table). To
  keep a seed out, list `<file>:seed` under `skip` in the repo's `.kit/managed.json` with the reason in the PR.
- `bun.lock` tracked and frozen in every gate but `fast`.
- The dependency bot (self-hosted, one timer, shared preset `services/renovate/preset.json` pinned by tag in the
  site config): grouped non-major PRs, majors only after approval on its dashboard issue, same 3-day minimum age,
  never automerge. Routine bumps stay digest lines unless an owner says otherwise. A repo joins by being listed in
  the site config's `repositories`; no repo config is needed.
- Host binaries are pinned with sha256 in the gates module's `src/security/tools.json` (skill `kit-vendor-cli`).
  The bot's regex manager raises a GitHub-released tool's `version` after 14 days; the PR's gate then fails until
  `tools.ts pin <name> <version>` (same PR) writes the sums. Never edit a sha256 by hand.
- Container images: `tag@sha256:<digest>` everywhere (compose, Dockerfile `ARG …IMAGE=` defaults, scripts); the bot
  keeps the digests fresh. A floating tag is a `compose-unhardened` finding in products and a test failure in the
  kit.
- Images (row 37): the bot's preset pins every `FROM` and compose `image:` digest and moves them weekly in one
  "container base images" PR; the final stage of each Dockerfile runs the distro upgrade (`apt-get update && apt-get
  upgrade -y` + clean lists, or `apk upgrade --no-cache`). The daily `security` job adds an `image rebuild` line for
  every image of the product built more than 7 days ago (host setting `KIT_SECURITY_IMAGE_MAX_AGE_DAYS`, 0 = off) and
  rebuilds it through the product's release. A third-party image whose newest digest still carries a finding: a
  host-security `vulns.accept` with `until` and the reason, never longer than the next upstream rebuild needs.
- osv-scanner runs in `gate full` when a lockfile changed; a new High/Critical with a fix fails; a missing scanner
  is "skipped", never "passed".
- SBOM (row 35): the host-security module writes one per running image (syft) and scans images and OS packages
  daily (grype); signatures only where an edition or channel requires them.
