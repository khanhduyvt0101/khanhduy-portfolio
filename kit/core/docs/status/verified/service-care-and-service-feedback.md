# Service care and service feedback (2026-12-02, one Mac)

`bun run check` green (autopilot contract test: the platform `service-care` prompt names the buildq inbox, `--fixed-in`, watch issues, error logs and `Fixes:`; the kit `bugfix` prompt names server logs). Rendered platform: `kit doctor` ok, with the job uncommented `autopilot run service-care --dry-run --json` exit 0 and the prompt holds those steps. Rendered web product: `bugfix` dry-run prompt holds the server-logs line, `gate:full` passed, `kit doctor` 0 errors 0 warnings. No real service-care run: no hosted services yet
