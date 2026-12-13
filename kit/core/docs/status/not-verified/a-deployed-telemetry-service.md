# A deployed telemetry service

Production now runs `services/watch` (switched 2026-12-08 on the existing data directory): health, ingest through the edge, issues, metrics and CLI reads are verified on
the real host. Still unproven: load (slow requests above 10 s were seen on batch, traces and overview reads), a backup
restore drill into a fresh data directory, retention jobs over real time, UI sign-in through an access proxy opened in a
browser. No source map or symbol file was sent to it, so symbolication of a real production stack trace is unproven. The
pack templates' own flow tests still use a local fake ingest. The Kotlin SDK change (host without a default) was not
compiled. The API Worker's source maps are uploaded from a build made beside the deployed bundle; whether they match the
deployed code on a real error is unproven.
