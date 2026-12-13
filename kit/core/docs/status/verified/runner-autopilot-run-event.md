# Runner `autopilot.run` event (2026-12-03, one Mac)

`bun test ./core/autopilot`: a production run whose watch reply is lost twice is posted 3 times and stored once (watch-style uuid dedupe); a re-queue keeps one outbox row; an abandoned run and a `needs you` run each give one event; a development runner sends none; no prompt names a hub
