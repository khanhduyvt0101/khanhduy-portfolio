# Host capabilities (closes: unset `KIT_HOST_CAPS` ran everything)

`core/gates/contract.test.ts`: a declared list is taken as is; unset, the android SDK and emulator are detected from a fixture SDK directory, `signing` and an own name never. On a rendered web + service + ios product on this Mac, unset: `gate deploy --plan --json` shows `host: detected [macos, simulator, xcode]`, no `signing`. The docker probe and the Windows and Linux branches were not run
