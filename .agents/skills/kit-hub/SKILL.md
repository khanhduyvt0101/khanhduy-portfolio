---
name: kit-hub
description: Use when setting up the hub or adding a hub page or number.
---

# kit-hub

The hub is the one place a person looks at every product: one domain, one login, one UI. It PULLS from the
services that own the data and stores only sessions and a fetch cache. Rules:
`kit/core/docs/standards/hub.md`; owners: `data-ownership.md`; alerts and digest: `reporting.md`.

Status: the service `services/hub` (module `hub-server`) is being built in phases. Until
`bun run kit add modules hub-server --json` succeeds in your platform repo, follow the rules with whatever hub the
company has and do not add pushes to it.

## Never

- Never add a route, cron, collector or prompt line that pushes data INTO the hub, and never tell an agent to
  "update the hub" or "report the run". The runner records runs (one watch event `autopilot.run` per run);
  collectors are deterministic scripts that write to the owner (watch events, cashbook entries).
- Never copy an owner's table into the hub, and never show a number from two sources.
- Never send a service token to the browser, and never give the hub an all-powerful admin token when a
  scoped one exists.

## Set up (in the platform repo, not in a product)

1. Ask the user for: the hub hostname (one name, e.g. `hub.<company-domain>`), the addresses allowed to sign
   in, and which services they run (watch, cashbook, feedback, buildq; each is optional).
2. Install: `bun run kit add modules hub-server --json`, then `bun install` and the platform gate
   (`bun run kit gate full --json`). It runs as a Bun process on the machine that runs the other services and
   calls them over loopback; feedback (an edge service) over HTTPS.
3. Environment of the hub (names only in the repo; values in the secret store, `secrets.md`):

   | Variable | Value | Scope |
   |---|---|---|
   | `HUB_LOGIN_EMAILS` | allow-listed addresses | who may sign in |
   | `WATCH_URL`, `WATCH_TOKEN` | watch read token for all projects (watch admin token API, scope `read`) | read |
   | `CASHBOOK_URL`, `CASHBOOK_READ_TOKEN` | cashbook read token for `/api/*`; plus a cashbook client whose config allows only the approve / budget / kill-switch / guard ops | read + listed ops |
   | `FEEDBACK_URL`, `FEEDBACK_HUB_TOKEN` | dedicated Feedback token with scope `read` | read |
   | `BUILDQ_URL`, `BUILDQ_HUB_TOKEN` | dedicated Buildq `ui_tokens` entry | `/v1/ui/*` reads |

   Leave owner tokens unset for read-only Hub. See `services/hub/README.md` for optional capabilities. A service
   that is not configured shows as "missing" on its pages; nothing else breaks. Mail for the magic
   link goes through the kit's transactional mail path (`services/watch/mail-relay` Worker, `HUB_EMAIL_WEBHOOK`).
4. Expose only the hub hostname to people. Every other public name is a machine hostname (watch ingest,
   cashbook client API, feedback API). Delete old UI-only hostnames once the hub covers them, without redirects.
   watch and cashbook have no UI in the kit; drop their old UI settings (`WATCH_UI_URL`, `WATCH_LOGIN_EMAILS`,
   cashbook `WEB_DIR`) from the host environment when you deploy the hub.
5. Turn on the alert path of `reporting.md` rule 14: watch's notifier, cashbook's alerts, the runner's reports,
   and the hub's daily fleet digest. Remove any other sender.
6. Prove it: sign in by magic link from a phone and a desktop; open every page; stop one service and see its
   numbers turn to "missing since <time>" while the other pages still load.

## What is red right now (agents): `hub-status`

Run `bun server/src/status-cli.ts --env-file <service env file> --db <hub db> [--history <db>] [--json] [--all]` from
the release the service runs (`services/hub`; script `bun run status`; a host installs it as `hub-status`). It prints
every item the fleet badges count, one line each: tab, product, item, reason, since, link (`--json`: badges, items,
grey "being handled" items, failed reads). It runs that release's own `createApp` in-process on a read-only snapshot
of the db (fetch cache, self-heal state) with the service's env minus every setting that makes the Hub act
(`SIDE_EFFECT_ENV`): no HTTP, so no login bypass, and exactly the page's rules. Counts always equal the badges (the
page's own lines when the enrichment differs). Exit 0 all green, 1 items, 2 read failed. Then fix each item at its
cause; grey items (a self-heal fixer is on them) are not counted.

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

## Add a number or a page

1. Find the owner (`data-ownership.md` rule 1). No owner, no number.
2. If the owner does not hold it yet, add the write at the owner: a watch event (`metric` for growth numbers,
   from a deterministic collector) or a cashbook entry. Never a hub table.
3. If the owner has no read endpoint for it, add one to the owner's API and its read client in
   `kit/core/service-read`, with a contract test.
4. In the hub: put it in Layer 2 under the Layer-1 number it explains (one config line or one section of that
   page). A new page only when no existing page fits, using the same shell and nav (`kit-ui`), fetching only on
   open, never prefetched.
5. Show the fetch time and "missing since" on failure (hub rule 10); add one test with the source down.
6. Run the platform gate and open the page on a phone and a desktop.

## Replacing an old hub

List every push into it (cron, daemon, script, prompt line, skill line), give each a pull replacement from the
table above, then delete the pushers and the prompt lines in the same change. Keep the old hub read-only until
the new pages show the same numbers for one compared day.
