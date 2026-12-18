## What each page reads

The switcher on top of the sidebar picks All apps (default: fleet line + one card per product) or one product;
every page then carries `?project=<slug>` (product pages `/p/<slug>/...`) and shows only that product's rows.
The hub is one project with two packages over oRPC (as every product): `services/hub/server` (Hono + `@orpc/server`,
one procedure per page in `server/src/rpc/`, each `{data, attention, freshness}` from one resolver per page behind
one shared page cache) and `services/hub/client` (React + TanStack Query + `@orpc/tanstack-query`). A fleet sidebar
badge is its page's own `attention`, read from the same query entry the page renders (`client/src/lib/rpc.ts`
`pageQuery` with the page's default input, normalised in `server/src/rpc/inputs.ts`); `GET /api/nav` and the
`attention` procedure are for agents, never the sidebar. `attention` is the items the page itself lists as needing a
person, from ONE function per page in `server/src/page-attention.ts`. Never give an item a rule of its own and never
count something the page does not list; a failed read is a "missing since" note, an item only after 15 min. Every
counted item is one row (`data-attention-row`) on the page: its own list (Health "Down now", Builds "Needs
attention") or the header's list of the rest. One incident = one place: an item has ONE owning page (Health: monitors,
scheduled jobs, machines, source outages; Autopilot: jobs; Costs: approvals; Builds: buildq issues; Errors: failed autopilot fixes and urgent issues nobody took for 1 h); the Overview owns
nothing (its "Needs you" sums the owning badges), products carry no status mark, monitors refused by the checked site
under one check name are one item, and an item a self-heal fixer works on is grey "being handled", not counted. Judge freshness (a machine "stopped
reporting") at the time its data was read, never against now for last good data kept while a read fails. A new page that can say `needs attention` gets its function, its procedure (contract + router + resolver), its
`NAV_PROCEDURES` entry, `attention={...}` on its header and a row in the client attention contract test (`docs/standards/hub.md` rule 15).

| Page | Reads |
|---|---|
| Overview `/` | watch projects, overview and uptime; cashbook month summary; feedback stats; the Autopilot card (job status counts, runs and cost today) |
| Health `/health` | watch uptime and monitors (job detail `/health/monitors/:p/:slug`); cashbook alerts; buildq overview (hosts); optional Machines (`HUB_MACHINES_PROJECT` `host.*`/`claude.*` metrics) |
| Product `/p/:id` | watch active users, trend (purchases = the ledger's `sale_recorded` when the product has one, else its `purchase_completed`), releases, issues, monitors, `metric` values; cashbook daily and fees; feedback reports; runs. Sales and revenue tiles include today (owner's day, `HUB_TIMEZONE`); users and cost use complete days |
| Analytics `/p/:id/analytics` | watch active, trend, funnel (core events, friendly names read under their wire names), releases; collector `metric` keys for revenue, orders, refunds, MRR, retention, app vs web and the funnel when no funnel events arrive (`src/analytics-metrics.ts`); where users come from (first-touch source funnel, watch SQL), where buyers come from (`purchase_completed` + the ledger's `sale_recorded`, one row per sale, the product's event wins), app installs by source (`src/analytics-attribution.ts`); cashbook daily for cost per sale and ROAS per source |
| Analytics, all apps `/analytics` | the same reads for every watch project: one row per product (funnel, revenue, sales, cost per sale) and the fleet's sales by source |
| Errors `/errors` | watch issues, issue detail, trend, events, work log |
| Replays `/p/:id/replays` | watch sessions (recorded or all) and replays |
| Events `/p/:id/events`, People `/p/:id/events/people` | watch event names, events (name/text/user filter), persons |
| Logs `/p/:id/logs` | watch logs (text, minimum level, service) and 24 h level counts |
| Releases `/p/:id/releases` | watch releases and release health |
| Costs `/costs`, `/costs/sources` | cashbook summary, daily, fees, budgets, guards, alerts (actions go to cashbook ops); vendors and sources |
| Builds `/builds`, `/builds/stats`, `/builds/hosts/:name` | buildq overview, jobs, job log, agent feedback inbox (reply, state); stats and fleet events; one host |
| Feedback `/feedback` | feedback reports, thread, attachments (reply, status); watch signals |
| Marketing `/marketing` | per product: social posts and channels, search and blog, communities, listings, email, ads, growth runs, marketing spend per channel; all apps: channels ranked across products (watch metrics, `search_row`, `autopilot.run`, `marketing.*` feed events; cashbook daily) |
| Autopilot `/autopilot` | every job of every product: runner `autopilot.jobs` inventory, `autopilot.run` events, `autopilot-<product>-<job>` dead-man monitors; status word per job (paused > needs you > failing > missed > over budget > healthy), problems first; job detail `/autopilot/:product/:job` |

Read clients live in `kit/core/service-read` (one per service: token, short timeout, one retry of a busy answer,
last-good cache). Agents answering Layer-3 questions use the same clients. Pages answer from the last good read while
it refreshes and hide failures shorter than `HUB_MISSING_GRACE_S`; "Watch data is unavailable" that a person sees
often is a slow source, not a hub setting: read `GET /healthz/reads` (p95, failures) and the source's own stalls
(watch `GET /health` `loop`), fix the source, and keep the `hub-reads` health probe in watch (hub.md rule 16).
