# Update check against a published latest-release URL

`kit update --check` and the doctor line (`core/cli/src/latest-release.ts`, off unless `kit.json` has
`latestReleaseUrl`) are covered by `core/cli/update-check.test.ts` with an injected fetch, and were run once through
the real CLI against a loopback server (newer, same, server gone). Not run: a published URL on the internet.
