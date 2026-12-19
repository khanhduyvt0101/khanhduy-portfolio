# Standard: hub

Applies to the hub a company runs to look at its products: the kit service `services/hub`, installed in the
platform repo as module `hub-server`, and any hub a company builds instead. Data owners: `data-ownership.md`.
Procedure (install, tokens, add a page or a number): skill `kit-hub`.

1. One hub, on ONE domain with ONE login, MUST be the only place a person looks. watch, cashbook, feedback,
   buildq and the autopilot runner keep their data and their APIs; they ship no UI of their own for people.
   Check: every question in rule 4 is answered without opening another tool.

2. The hub MUST PULL from the owners' read APIs, server side, with one read-scoped token per service held in the
   hub's environment and never sent to the browser. NOTHING pushes to the hub: it has no ingest route, and no
   agent, prompt, cron or collector may "update the hub". A collector is deterministic code that writes to the
   data owner (watch events, cashbook entries); the autopilot runner records each run as one watch event and
   publishes its job list (`autopilot.jobs`) when it changes, so the hub never keeps a job registry. That list is
   the current schedule: a job it no longer lists and that has not run for 2 days is retired, shown muted and
   left out of every count, so a renamed or moved job never stays "failing".
   Why: push pipelines into a hub grew into dozens of jobs, daemons and hand-kept catalogues that broke quietly,
   and every new job or metric cost an agent session to register.
   Check: `rg -n -i 'hub' kit/core/autopilot/prompts` is empty; the hub's routes have no POST that stores data.

3. The hub MUST store only sessions, single-use login tokens, a last-good-fetch cache (source, key, body,
   fetched_at) and the digest's last-sent state. No metrics, no history, no copy of an owner's table; it needs no
   backup.
   Why: a second copy of a number drifts and goes stale while looking current.

4. Every number MUST be shown once and MUST come from exactly one owner; the hub MUST NOT recompute it its own
   way or show the same quantity under two names. Layer 1 (default view, for a non-technical owner) shows exactly
   these per product, with totals on one fleet line:

   | On the card | Meaning | Owner |
   |---|---|---|
   | Status word | `ok` or `needs attention`, with one sentence why | derived in one place in the hub from the rows below and watch health |
   | Users | people who used the product in the period | watch |
   | Errors 24 h | errors in the rolling last 24 h and new problems | watch |
   | Revenue | money received, refunds subtracted, production only | cashbook |
   | Cost | money spent, every environment, agent runs included | cashbook |
   | Open reports | user reports not closed | feedback |
   | Decisions waiting | owner-tagged runs (`needs_you`, `autopilot.md` rule 17) with no later ok run and no `.closed` row, owner approvals | watch `autopilot.run` events, cashbook |

   The fleet line adds one "Needs you" count (rule 15) and money. One period and one currency.

5. Layer 1 MUST use plain words: no developer terms (p95, PR, deploy, token), no ids, no decorative charts.

6. Layer 2 opens from a click on a number and MUST show only that number's breakdown (by platform or source, over
   time, the items behind it, and where it came from with its fetch time). The parts MUST add up.

7. Layer 3 is not UI: a person asks their agent, which reads the same owner APIs (`kit/core/service-read`). A
   question asked often becomes a Layer-2 chart under the number it explains, not a new page.

8. Adding a number MUST NOT grow Layer 1. It needs one owner first (no owner, no number); the owner gets the
   write (a watch event, a cashbook entry) and the read endpoint; the hub gets one Layer-2 line in its config.

9. A "day" and the timezone MUST be those of `data-ownership.md` rule 4. The hub computes none of its own.

10. Missing or late data MUST be shown as missing, with the time of the last good fetch, never as zero; a failed
    fetch still unanswered after 15 minutes is ONE attention item, on the page that owns that source's outages (Health
    for the sources it reads, Feedback for Feedback); every other page shows it as its missing note (a shorter gap is
    the missing note only everywhere). A product card's status follows only its own facts (monitors down, decisions
    waiting, new problems, over budget); a failed read of that product is a quiet note on its card (a reason once it
    lasts 15 minutes), and a fleet-wide failed read is the page's notice, never a mark on every card. Why: data sent
    to the wrong place otherwise looks like a quiet day, and a read that timed out once while the services were busy
    turned sidebar badges red beside pages that showed their data. A page answers at once from its last good read
    (up to `HUB_STALE_S`) while a refresh runs; a read failing for less than `HUB_MISSING_GRACE_S` (180 s) while
    good data is shown is retried quietly, longer is the note. A failure continues an earlier one only while that
    read is retried within 5 minutes or the source answers nothing in between: two blips an hour apart are not
    "unreadable for an hour" (`kit/core/service-read`).

11. Actions (reply to a report, approve a budget, flip a kill switch) MUST pass straight through to the owner's API
    with `x-acting-user: <email>`, using a token limited to those actions. The hub keeps no copy of the state and
    never changes issue state (the runner is its only writer).

12. Login: magic link to an allow-listed address (`kit/core/identity`): opening the link only shows a confirm
    page, a same-origin POST consumes the single-use token. An access proxy may sit in front only while moving.

13. Hostnames: ONE UI hostname (the hub). Every other public hostname is a MACHINE hostname that SDKs, clients,
    runners and hosts call (watch ingest, cashbook client API, feedback API). Old UI-only hostnames are deleted
    once the hub covers them, with no redirects; machine hostnames keep working. Kit services ship no UI of their
    own (watch, cashbook): their APIs take bearer tokens only, and people sign in to the hub alone.
    Why: four UIs meant four logins, four looks and ~50k lines nobody used.

14. Pages are light: refresh only the visible tab, at most every 60 s on overview and health pages, no prefetch of
    every nav entry; the server caches each source 10-60 s.
    Why: one open tab of a prefetching dashboard made thousands of calls a day.

15. A sidebar badge MUST be its page's own `attention`, read from the SAME client query entry the page renders: the
    hub is one project with `server/` and `client/` packages over oRPC; each page is one procedure answering
    `{data, attention, freshness}` from ONE resolver per page behind one shared page cache (stale-while-revalidate,
    concurrent reads coalesced), and the sidebar subscribes to those page queries with the page's default input
    (normalised, so it is the same entry), never to a second aggregation read at another time. `attention` is the items
    the page itself lists as needing a person, from ONE function per page (`server/src/page-attention.ts`) that also
    gives the header its status word. Every counted item is one row on the page (`data-attention-row`): the page's own
    list (Health "Down now", Builds "Needs attention") plus the header's list of the rest (a source unreadable for a
    while); a page that says ok has none, nothing is counted that the page does not show, a
    page whose read failed shows the error and has no badge. Pages not open refresh at most every 2 min while the tab
    is visible (rule 14). The `attention` procedure and `GET /api/nav` resolve the same replies for agents. Why: a
    Builds header said `needs attention` while only Overview had a badge; later badges counted reads that timed out;
    then a separate `/api/nav` burst kept red badges beside pages that all said nothing needs you. Check:
    `bun test` in `services/hub/client` (`test/attention-contract.test.tsx`: badge == attention.count == rendered rows
    for every fleet page, on a captured live fleet, with timeouts, stale data and partial outages) and in
    `services/hub/server` (`nav-same-query`, `page-cache`, `hub.test.ts -t "sidebar badge"`, `nav-live`).
    One incident = one place: every item has ONE owning page, the only page that counts it and the only badge it
    lights (Health & machines: monitors, scheduled jobs, machines, source outages; Autopilot: jobs; Costs: approvals;
    Builds: buildq's own issues, its machine cards are Health's; Errors: an issue whose autopilot fix failed, and an
    urgent issue nobody claimed for an hour, e.g. a stopped supervisor no user reported). Monitors refused by the site they check (429/403)
    under one check name are one item listing them all. The Overview owns nothing and has no badge: its "Needs you"
    count is the owning pages' badges summed, its list one link per item to the page that counts it; a product
    carries no status mark (no sidebar dot, no header chip), its reasons are links to their owning pages. An item a
    self-heal fixer works on (within its window) is listed in grey as being handled and not counted; still there after
    the window, it counts again. Red is the owning page's badge and list only. Why: one Apple 429 on the App Store
    checks lit two sidebar badges, the products' dots and headers, four tiles and two lists; the owner read many
    problems where there was one. Check: `test/attention.test.ts` (dedupe, owners), `nav-live` (one refused check in 3
    products = one Health item; a fixer at work = no badge), client `attention-contract` (Overview badge none,
    "Needs you" = sum).

16. Reads have an SLO: page reads of each source p95 under 1 s and under 0.1% failed (`GET /healthz/reads`, last
    hour), and one synthetic read of watch a minute. `/healthz/reads` answers 503 only when a source had no good read
    for `HUB_SOURCE_DOWN_MIN` (10); watch probes it (`WATCH_HEALTH_PROBES`) and opens one issue, so a person hears
    only about a hub that really cannot read, never about a slow minute. Why: a 9 s freeze of watch twice in an hour
    read as "Watch unreadable for 48 min" while watch answered. Check: `bun test services/hub/server/test/watch-reads-1210.test.ts`.

17. Colour is honest: red MUST mean "needs the owner now", i.e. a live item an owning page counts (rule 15) and its
    badge; amber means "keep an eye" (a threshold near, a "Needs you" sum on the Overview); everything else is calm.
    Product identity (the sidebar letter avatars, the product header) uses the `--identity-*` palette of cool hues,
    the products table carries no identity dot and grey sparklines, and chart series (`--series-*`) never use red,
    orange, amber or pink; a legend swatch of a zero count is grey. A past outcome (a run, build or sync that
    failed, an error level, a regression, a trend going the wrong way) is a plain word or grey, never red: the
    autopilot works those and the one that needs the owner is counted where it lives. Meters turn amber at their
    threshold and red only when the page counts the same thing: CPU is never red (not a counted item), amber from
    80 % with no buildq job, and a CPU at >= 95 % for 15 min (15-minute load per core >= 0.95) with no buildq job adds
    an amber line to the machine card; disk red only under its Buildq floor, memory and disk amber from 90 %. Amber
    is a yellow (`--warn`), never a second red. Why: identity dots, a red "failed" chip on a run the autopilot had already retried and a red CPU bar
    at 62 % read like alarms next to the one real item. Check: `bun test services/hub/client/test/colour-rule.test.ts
    services/hub/client/test/cpu-tone.test.ts`.

18. Money and users follow ONE metric contract (`services/hub/server/src/metric-contract.ts`); every card, tile,
    table, digest line and report that shows revenue, sales or users reads it, and names its window on the card
    ("Revenue · net · Dec 1–19", "Users 7 d · to Dec 18").
    - Revenue = the cashbook revenue ledger once it books revenue for any product (then the only source; a watch
      revenue metric is read only by a hub whose cashbook books none). Per currency: gross, refunds (count) /
      refunded (amount), net = gross - refunded, sales = sale entries. Production only; test mode, staging, voided
      owner tests and $0 / 100 %-off orders are never entries; a refund counts on the day it was made. USD is the
      headline, another currency (VND) is shown beside it, never converted or added.
    - Windows: "month to date" = calendar month of the business zone (`HUB_TIMEZONE` = cashbook's) through today
      (header, Overview card, Money this month, fleet line, Costs, digest); a period tile = the last N business days
      incl. today, from cashbook `/api/revenue` (per day), and says so. Paid sales = the ledger's sale entries.
    - Users = unique persons with a production event (watch `person_day`, identities merged, bots/internal/server
      counters excluded at ingest). DAU one UTC day, WAU the 7 days ending it, MAU the 30, exact for every day of any
      range. "Users 7 d" = the WAU of the newest complete day, the same number as the Overview and Analytics WAU.
    Why: the header and Overview read a watch metric that lagged the ledger by one sale ($1,990 / 11 sales) while
    Costs read the ledger ($2,438 gross, $2,239 net, 12 sales), and a long watch read carried a week-old WAU (56)
    beside the header's 5,680. Check: `bun test services/hub/server/test/metric-contract.test.ts`; daily
    `bun services/hub/server/src/money-check.ts` (exit 1 on any drift, run under a watch cron check-in).
    - Every other number shown in more than one place follows the same rule: one source, the window on the card,
      same window = same number (`consistency.ts` checkPages, run by money-check and by any demo built from a
      snapshot). Cost = cashbook (summary month = its daily rows; header, fleet table, Money this month, Costs:
      "Cost · Dec 1–19"; the product Overview tile, Analytics and fleet Analytics: the period's business days incl.
      today, "Cost · Nov 20 – Dec 19"). Profit / Net = USD net revenue - cost of the same month (Overview Net =
      Costs Profit). Budget used and forecast = cashbook's summary (= its budget list), forecast window = the whole
      month. Errors: "Errors · last 24 h" (watch rolling 24 h) and "Errors · <complete UTC days>" are two named
      windows, never one label. Sign-ups = the product's own count (collector metric `signups`, `new_users`,
      `accounts_created`, `waitlist_signups`), else its `signed_up` events; a store click is not a sign-up.

## Not built

- `services/hub` itself is being built in phases; until it ships, a company's own hub follows these rules.
- Revenue collectors for stores or payment providers: products send entries (`recordRevenue`); a hub that cannot
  read revenue yet shows it as missing (rule 10), never as zero.
