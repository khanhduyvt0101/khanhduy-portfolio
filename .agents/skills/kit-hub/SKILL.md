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

What each page reads: `references/page-data.md`

## Money and users: one contract

Revenue, sales and users on any card come from `services/hub/server/src/metric-contract.ts` (hub rule 18): revenue =
the cashbook ledger (net, gross, refunds, sales; USD headline, other currencies apart), users = watch unique persons,
"Users 7 d" = WAU of the newest complete day. Every card names its window. A new money or users card reads those
functions, never a watch metric beside them. Drift: `bun services/hub/server/src/money-check.ts` (exit 1 names it).
Cost, profit, budget, forecast, errors and sign-ups too: one source + the window in the label (`windowed()`), and a
number shown twice gets a `consistency.ts` check (money-check and demo builds run it).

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
