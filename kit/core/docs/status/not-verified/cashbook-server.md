# Cashbook server

**Cashbook server** (`services/cashbook`): runs in production since 2026-12-06.
In the kit's own tests, collectors, hub exchange, chat alerts, report commands and kill actions use fakes (4 tests
that need recorded vendor data are skipped); what production exercised is not recorded here. `client/cost-log.py` was run offline only (help, one
queued write). `kit update` of the installed module was not rehearsed. **Revenue**: stored by the server, no retry
or outbox in the client, one refund entry per order; the web template's webhook wiring is typechecked, not
exercised by a test. The `fixed-costs.json` reader is not in the kit.
