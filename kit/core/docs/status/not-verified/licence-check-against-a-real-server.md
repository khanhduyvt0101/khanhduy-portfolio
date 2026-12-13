# Licence check against a real validate endpoint

The licence extension point (`core/cli/src/license.ts`, off unless `kit.json` has `license`) is covered by
`core/cli/license.test.ts` with an injected fetch and clock: every state and exit code, the 24-hour, 1-hour background and 30-day
windows, the notice blocks, `kit init` / `kit update` / `kit doctor` refusing. Not run: a request to a real
validate endpoint, and a kit copy that ships with the configuration set.
