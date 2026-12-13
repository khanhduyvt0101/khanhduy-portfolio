# Strict gate per platform (closes: a web + ios product could not do a strict web release from a Linux host)

`core/gates/contract.test.ts`: with the released packs given, only their skipped steps and the product's own block. Rendered web + service + ios product on this Mac with `KIT_HOST_CAPS=macos`: `gate deploy --strict` exits 5, `--strict --platform web` exits 0 and still reports `passed, incomplete`, `--strict --platform ios` exits 5. Autopilot job `deploy: { platforms }` passes the flag (typecheck only, no run)
