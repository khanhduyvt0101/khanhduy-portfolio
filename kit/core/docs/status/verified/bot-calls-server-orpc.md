# The Discord bot calls the product API through oRPC

Linux host, 2026-12-08: rendered with web + discord, the bot's `/status` typechecks against the server's real
`Router` (renaming the server procedure fails the bot typecheck) and the bot tests call it through `@orpc/client`
against a fetch stub (service token header, refused token reported, not served without `API_URL`/`SERVICE_TOKEN`).
The server tests accept the right `x-service-token` and answer 401 for none, a wrong one or no secret. Rendered
with discord only, the bot typechecks against the stand-in `src/api-router.ts` and its 16 tests pass. The full
default skeleton passed gate fast/full/deploy with doctor 0 warnings. Not run: a real bot against a deployed API.
