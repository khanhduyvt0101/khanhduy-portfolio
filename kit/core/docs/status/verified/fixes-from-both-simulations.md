# Fixes from both simulations

`kit add modules`, the adopt deviations `no-pack`, `pack-step-unrunnable`, `direct-sdk-import`, `gates.disable` prefixes, `skip` in `.kit/managed.json`, step `outputs`, job `precheck` and `deploy.run`, `verify.run` facts: each has an assertion in the module's test; `kit adopt` + `kit add modules` re-run on a fresh copy of the small product changed no existing file
