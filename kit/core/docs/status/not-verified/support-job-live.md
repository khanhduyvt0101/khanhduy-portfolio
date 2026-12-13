# Support job live

`support` was only dry-run; its precheck was never pointed at a deployed feedback service, and
the reply operation and inbound support mail it relies on come from the feedback service's email channel (separate
change). The Himalaya steps of `kit-support` were not run against a real mailbox.
