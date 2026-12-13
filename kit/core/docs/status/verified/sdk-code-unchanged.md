# SDK code unchanged

`bun run verify:vendored`: every watch SDK file under `core/watch` matches its sha256 in `core/watch/UPSTREAM.json` (the kit is the source); the cashbook client in `core/cashbook` is byte-identical to `services/cashbook/sdk/ts`. No other checkout is needed
