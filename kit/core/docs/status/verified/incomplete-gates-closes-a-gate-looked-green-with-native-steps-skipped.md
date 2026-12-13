# Incomplete gates (closes: a gate looked green with native steps skipped)

Same test: a skipped capability gives `incomplete` and the summary `passed, incomplete (...)`. Rendered product with the ios pack and `KIT_HOST_CAPS=macos`: `gate full` exits 0 with `passed, incomplete (3 steps need: simulator, xcode)`, `gate full --strict` exits 5. Autopilot test: the runner calls `gate deploy --strict`
