# Waiting on native processing (no session open)

Native release scripts have a submit half that returns at once (`release.sh start`, `upload.ts --yes`) and a
poll half that blocks with a deadline (`release.sh finish`, `play-status.ts`). Rule: `deploy.md` rule 3.

1. Run the submit half and end your turn. External processing is not post-release monitoring. Never run the poll half inside an agent session, never write a poll
   loop, never use a fixed sleep.
2. In an autopilot run the poll half is the job's `verify.run` in `kit.config.ts`
   (`verify: { run: "<the poll script>", timeoutS: <deadline> }`, `kit/core/autopilot/README.md`): the runner
   executes it after the deploy gate, with no session open, and reports a failure as `verify_failed`.
3. Outside an autopilot run a person starts the poll half and reads its exit code: `0` done, `5` failed or
   timed out (the next session gets the output and fixes or reports it), `3` credentials.
