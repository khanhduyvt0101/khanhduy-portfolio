## Many products on one host: fleet lanes

More than a few products on one agent host: schedule them by fleet lanes (`autopilot.md` rule 19) instead of one
scheduler job per product job. Build the manifest (`autopilot fleet manifest --write`), run the lanes `--shadow` for at
least two ticks of each lane, read `autopilot fleet diff`, then cut each product's lanes over one by one: pause its own
jobs of that lane first, then set the lane to `fleet` in `<state>/fleet/owners.json`. Rollback = lane back to `legacy`
and resume its jobs (queued items are dropped at claim). Keep the paused jobs a week before deleting them.
A lane is ready when the diff shows two clean ticks of it, no missed/extra slot and every step's next slot equal to the
scheduler's (weekly/monthly steps need no fire in shadow); a product whose kit.config changed since its manifest is
refused until its manifest is rebuilt. A job moved into `care` by `lane:` keeps the care rank of its kind.
