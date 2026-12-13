# Kit services in watch

cashbook telemetry, the `/health` probes and cashbook's watch probe ran only on loopback;
never against deployed services or across hosts. buildq (Go) sends no errors or check-ins to watch yet; only its
`/healthz` can be probed.
