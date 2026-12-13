# Standard: data ownership

Applies to SDKs, the autopilot runner, collectors, the hub and prompts. Contract: `docs/ARCHITECTURE.md`
sections 5 and 8.

1. Each kind of data MUST have exactly one owner. Everything else reads from the owner.

   | Data | Owner | Written by |
   |---|---|---|
   | Errors, events, signals (thumbs, cancel or paywall reason, corrections), issue state | watch | SDKs in the app; the runner for issue transitions |
   | Reports (a bug, idea, question or praise with screenshots and diagnostics, handled and given a status) | the feedback service (`services/feedback`) | Apps and product backends through its API; agents through its admin API. It sends watch one count event per report, never the content |
   | Money, both directions: cost (paid calls, agent runs, vendor bills, fixed costs, budgets) and revenue | cashbook | `guard()` and `recordRevenue()` in the product; the runner; collectors on the cashbook server (`services/cashbook`; into a platform repo at `kit/services/cashbook`: `kit add modules cashbook-server`) |
   | Run history | autopilot runner ledger; the shared view is one watch event `autopilot.run` per run | The runner, keyed by `run_id` (production runner only) |
   | Growth numbers (SEO, social, store) and host health | watch (`metric` events, check-ins) | Deterministic collector and host-check scripts, never an agent |
   | What a person sees | the hub | Nobody: it only pulls from the owners. Nothing pushes to the hub (`hub.md` rule 2) |

   Why: two writers of one quantity drift apart, and nobody knows which figure is right.
   Check: review against the table when a writer is added.

   Cashbook is one ledger of cost AND revenue, not an accounting system (no accruals, tax, payouts or
   invoices). Every entry carries product id and environment (`environments.md` rule 3); cost is recorded in
   every environment. The guard and budgets apply to cost only. A refund is a revenue entry with the refund flag.
   Recurring costs nobody can pull from a vendor (subscriptions, servers, domains, store memberships) are
   declared in `fixed-costs.json` in the platform repo, changed by a reviewed commit and never by an agent command:
   `{ "schema": 1, "costs": [{ "vendor", "product" (fleet id, or `ops`), "amount", "currency",
   "period": "month" | "year" | "once", "start", "end"?, "evidence" (invoice or plan page) }] }`.
   A documented shape only: nothing in the kit reads the file yet. Agent cost is recorded only by the runner,
   through cashbook's `agent-run` op; an agent never writes a cost by hand, and a purchase it made is declared
   in `fixed-costs.json` by a reviewed commit. AI subscription fees stay under company cost (`ops`). Cashbook’s
   allocation report attributes them by recorded run count, separately from product costs and API budgets.

2. Agents MUST NOT write metrics, run records, costs or issue state. Prompts MUST NOT tell them to. An agent
   writes only `Fixes: <ISSUE-ID>` in the commit or PR, or (bugfix, no code change, with evidence such as later
   successful runs) the issue in result.json `resolve`; the runner moves the issue. `--force` MUST NOT be used.
   Why: write instructions spread over prompts make many agents write the same state their own way; `--force`
   skips the owner's checks.
   Check: `rg -n -- 'cost-log|--force|watch (work|resolve|ignore)'` over prompts and agent docs returns nothing.

3. A product id MUST match `[a-z0-9-]+` and be the same string in watch, cashbook, the hub and the ledger.
   `fleet.json` is the only catalogue.
   Why: an id spelled differently per system splits one product in several; an unchecked list keeps dead jobs.
   Check: `bun run kit doctor --fleet <fleet.json> --json` has no `fleet-unknown-id` or `fleet-invalid` finding.

4. Timestamps MUST be stored in UTC. A "day" MUST be computed in one place, with the timezone from
   `kit.company.ts`. No table stores a pre-computed local day.
   Why: days counted in different timezones give the same day different numbers.
   Check: review of the schema: no local-day column.

5. Every event MUST carry an idempotency key (`run_id`, `event_id`) and MUST be written as an upsert.
   Why: retried writes without a key count a run twice and leave rows stuck `running`.
   Check: `bun test kit/core/autopilot/contract.test.ts` (the same `run_id` twice is one row).

6. Writers MUST deliver through a local outbox with retry, and a client or CLI that fails to deliver MUST exit
   non-zero.
   Why: a pull that times out or a CLI that always exits 0 drops data silently.
   Check: the runner's contract test (`autopilot.md`): an undelivered record makes the flush exit non-zero.

7. A run whose process died MUST be closed as `abandoned` by the runner: the next `autopilot run` closes rows
   still `running` past their time limit (there is no heartbeat and no sweeper).
   Why: a process that dies leaves a phantom `running` row forever.
   Check: the runner's ledger has no `running` row older than the job's timeout.

8. Local bug ledgers (`bugs.md`, `bugs.jsonl`, `issues.json`, handled lists) MUST NOT exist.
   Why: bug state kept in two places drifts with no reconciliation.
   Check: `rg --files -uu | rg 'bugs\.(md|jsonl)|issues\.json|handled\.json'` returns nothing.

## Not built yet

- Revenue: products send entries (`kit/core/cashbook/README.md`) and the cashbook server stores them; the kit
  ships no collector for stores or payment providers (`hub.md`).
- A scripted daily reconciliation of run counts and cost between the ledger, cashbook and watch (totals of the
  same spend otherwise disagree). Until then compare the ledger with the cashbook total by hand.
- Services rejecting writes for ids that are not in `fleet.json` is a rule for the services, not checked here.
