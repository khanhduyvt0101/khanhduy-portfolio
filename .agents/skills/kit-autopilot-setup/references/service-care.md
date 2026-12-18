## Platform: service-care

In the platform repo that hosts the kit services (`infra/`), enable the daily job that fixes them. Uncomment the
`service-care` entry in the platform `kit.config.ts` (kind `custom`, `merge: "auto"`, a `deploy.run` that deploys
the changed services), keep `autopilot/prompts/service-care.md`, then steps 5-10 above. Its scheduler
environment needs a watch read token for the service projects and, when buildq is hosted, `buildqctl` with
operator access (checklist items, names only). The platform repo is not a fleet product: book its run cost to
the shared cashbook project with `autopilot.cashbook.project` (e.g. `"ops"`). Dry run: `autopilot run service-care --dry-run --json`;
`data.prompt` must show the buildq inbox, watch issues and error-log steps. Rule: `autopilot.md` rule 16.
