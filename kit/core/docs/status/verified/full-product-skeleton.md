# The full product skeleton (`kit init product` without `--platforms`)

Linux host, 2026-12-08: `kit init product --id example` into an empty dir gave packages util, server, client,
website, bot, mcp, ios, macos, android; `bun install`, `gate:fast --all --no-cache`, `gate:full` and `gate:deploy`
passed (native steps skipped as `incomplete` for missing xcode, simulator, android-sdk, signing); `kit doctor` 0 errors,
0 warnings. Server tests prove oRPC client -> server after a magic-link sign-in (signed out 401, bad input 400), in production through a fake `EMAIL`
binding. The rendered product's `macos` `scripts/test.sh` and `ios` `scripts/unit.sh` ran once through buildq on a
macOS host with exit 0. Not run: Android lanes, Simulator smoke, any real deploy (the client's gradual release is proven as a dry run only).
