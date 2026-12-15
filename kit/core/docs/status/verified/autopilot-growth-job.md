# Autopilot `growth` job (note 0.2.0-autopilot-growth-job)

Verified: `bun test kit/core/autopilot/growth.test.ts` (kind defaults, prompt size, funnel counting with test, bot,
link-checker and own-domain traffic). `autopilot run growth --dry-run --json` on copies of two live products with
their runner env (read-only watch token): the briefing's funnel for the same 14 days equals the fleet's hand-checked
report for one product (every channel and step) and differs by at most 1 person per cell for the other (reads a few
minutes apart; that report also drops two owner test devices by model, which the kit leaves to `is_internal`).

Not verified: a real run (agent session, docs/growth.md commit), search numbers in the briefing (needs a host
timer running `scripts/search.ts collect`). Since note 0.2.0-growth-decides-and-logs the job merges its docs
(`merge: auto`, docs-only gate) so `docs/growth-decisions.md` is on main for every other job.
