# Service installers not run for real: buildq, feedback, forge uninstall

`services/buildq/deploy/install.sh` (dispatcher), `services/feedback/deploy/install.sh` (hosted Worker) and
`install.sh uninstall` of `infra/forgejo` are covered by tests with a scratch prefix and stand-in tools only: the
units, the seeded `server.json`, the deploy command lines, exit codes and what is removed. Not run: a real buildq
build and start from the seeded config on a host with Go; a real feedback deploy (migrations, rollout, health)
against a hosting account; a real forge uninstall on a host that runs one. `host-runner` and `host-resources` keep
their own installers (`install`, `--check`; no `uninstall`, no exit code 3). Run for real: watch, cashbook and hub
(`verified/service-installers-real-host.md`).
