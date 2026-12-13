# Autopilot host capabilities (closes: job `needs` read only the declared list)

`core/autopilot/contract.test.ts`: `KIT_HOST_CAPS` unset gives the same capabilities as `kit gate` detection (OS only for a job needing `signing`); the run tests declare an empty list so they do not depend on the machine
