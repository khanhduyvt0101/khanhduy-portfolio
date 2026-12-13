# Doctor checks a job prompt only when `job.prompt` is set

Doctor checks a job prompt only when `job.prompt` is set (not `autopilot/prompts/*.md`, not a `custom` job
without one). A `release` job that commits nothing ends as `no_change`. With `deploy.run` that only starts a
release, `KIT_COMMIT` is the merge commit, not what finally shipped.
