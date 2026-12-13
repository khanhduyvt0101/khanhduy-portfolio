# Doc references in services

`test/check-doc-refs.ts` (first step of `bun run check`, about 35 ms) fails on any `docs/*.md` cited under `services/` that does not exist; watch's 19 missing docs now point to `services/watch/docs/OPERATIONS.md` or `SELF-WATCH.md`. `services/buildq` is excluded while it is rewritten (3 dangling refs there)
