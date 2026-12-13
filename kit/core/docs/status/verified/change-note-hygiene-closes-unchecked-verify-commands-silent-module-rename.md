# Change-note hygiene (closes: unchecked `verify` commands, silent module rename)

`test/e2e.test.ts`: every `verify` entry of `releases/*/changes.json` passes; a fixture with an unknown flag, a missing test path and a renamed module without a note gives three problems, one less once a note names old and new id. One shipped entry (a build-tool wrapper the kit does not ship) was replaced
