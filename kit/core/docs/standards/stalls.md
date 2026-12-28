# Stalls: every unit of work has a budget and an owner

Nothing on an agent host may sit stuck without its owner knowing, and a stuck unit must not slow delivery. A timeout
alone is not the goal: most stalls (a rebase conflict nobody owns, a queue no leader works on) are finished-but-unowned,
not slow. So every unit of work has a visible age, a budget and a named owner who acts. The host tool
[`kit-stuck`](../../host/host-tools/kit-stuck/README.md) enforces it.

## Rules

1. Every unit of work (build job, gate, merge-train entry, release, lock hold, scheduled unit, agent child, background
   process) MUST have: a **progress signal** (output grows, a transcript line, a state file changes, its process tree
   uses CPU or I/O), a **no-progress budget** on that signal, and a **wall-clock budget** as backstop. Where no
   progress signal exists (a queue wait, a lock age), the wall-clock budget is the signal.
2. Budgets come from the unit's own history where it is measured: `clamp(2 x p95 of its green runs, floor, cap)` over
   the last 50 runs, defaults below until 5 runs exist. Only successful runs feed it, so a week of stalls cannot widen
   the budget that should catch them. The table is the floor and the fallback; change it here, not in code comments.
3. An exit code nobody reads is not a hand-off. A tool that stops with "a human must fix this" MUST leave a state the
   watchdog can see (a result file, a failed unit, a queue entry) and name the next step in it.
4. Order of response, never skipped: (a) the one safe automatic fix of that class, at most once per item per 24 h;
   (b) the lead (an agent turn on the agent host) when the fix did not clear it or the class has no safe fix; (c) the
   owner only when delivery is blocked and the item is still open 30 min after the lead's second wake-up. Owner
   messages go through the host's report router (urgent lane, at most 2 per incident), never directly.
5. Safe automatic fixes are only those that cannot lose work: delete a git lock file no git process owns; end a lock
   holder or an agent's tool whose process tree showed no CPU and no I/O for 5 min (a dead lease; never a tree
   driving remote or container work, never a bounded `sleep` the agent chose inside its tool cap); cancel a build job
   past its learned budget whose output did not grow for 5 min (its caller's retry runs it again); start one merge-train
   leader for a queue nobody leads. Never kill a busy process, never cancel a queued job for its age, never edit a
   train's queue or result files, never thaw a frozen main.
6. The lead wake-up costs nothing while nothing is stuck: the scheduled lead job's pre-run script is `kit-stuck
   lead-gate`, which skips the model turn when no item needs judgment. An item wakes the lead when new, then after 15,
   30 and 60 min; the lead acks what it took (`kit-stuck ack <id> "<what>"`).
7. The watchdog itself is watched: one watch check-in `stuck` per scan (every 2 min); a missed check-in shows on the Hub.
   The check-in is red only for a real unhandled stall: a delivery-blocking item open 15 min (the lead had its turn)
   and not acked. Capacity items (a nearly full child pool, a load-gated queue wait) wake the lead but never turn the
   Hub red or page the owner: they are waits, not stalls. An ack survives the item clearing and returning within 1 h
   (a pool flapping at its limit). A long-lived worker's own lifetime lock (a merge-train leader) is not a watched lock:
   its progress is judged by its own probe (train result age), never by how long it holds the lock.
8. Agent hosts MUST NOT let a full child pool run a new child inside the lead's own turn: keep the pool above the
   measured peak, give children a no-progress cap of their own (the agent host's child inactivity setting), and queue
   work when the pool is nearly full (`kit-stuck` reports `pool`).

9. Item SLA: every item an autopilot works (a watch issue, a user report, a build-queue feedback item, a failed or
   held run, a live-chat escalation, a `ROOTFIX-NEEDED` line in a run log) has an age budget by state: open 24 h, in
   progress 12 h, waiting on the reporter 7 days; a user report whose fix waits for a scheduled release waits until that
   release time + 12 h (the first promised time: a release that does not happen escalates). In progress with no activity for 6 h is **stalled**: a `kit-stuck`
   probe item whose safe fix is the source's re-queue (back to the state its job reads). Past the budget, or stalled
   again after the re-queue, it is **escalated**: a fresh, stronger agent run (the escalation job, pre-run script
   `kit-sla lead-gate`) gets the full history with a root-cause prompt, must try a different approach and may change
   the Kit. Still open 12 h later: ONE owner digest line with the reason (the run's last `kit-sla note`), never an
   at-once message, and the item stays on the Hub until it is settled. An item is never silent: every card on the Hub
   shows its open items' age and SLA state, items past their budget are a card reason, and the `sla` check-in turns red
   when a breached item has waited 1 h for its escalation. A person or agent who owns an item says so with `kit-sla
   ack <id> "<who>: <why>"` (24 h at most); there is no permanent silence. An unowned watch issue (no work state)
   gets its owner after 2 h: `kit-sla` wakes that product's bugfix job (a due retry of its `kind: bugfix` job), whose
   precheck names the issue and whose run claims, fixes and resolves it; every product's issues have this one owner. The host tool
   [`kit-sla`](../../host/host-tools/kit-sla/README.md) enforces it.
   Why: items the normal job did not settle sat "in progress" for days (a build-queue feedback item 2 days, user
   reports 4 days) while every dashboard said green: the job that owned them was paused, its precheck filtered them,
   or it claimed them and never came back. Open counts were deliberately never attention, so nothing ever escalated.
   A High/Critical vulnerable package whose fix the daily security job does not make (a new major, or its tries are used
   up; in a lockfile or in a running image) is an item too (source `security`, 24 h): then one escalation run per package
   raises it in every product that carries it, or accepts it with a date and a reason. A PR an agent opened and left
   open for 24 h (source `agent-prs`; not a draft, no live run, no `needs: owner(...)`) is one as well: the run lands it
   through the full gate or closes it with the reason. Both are agent work, never an owner question: an unsettled item
   goes to the next run a day later, three in all, before the owner hears of it once. Why: the security job reported
   the same major as out of scope every day while 14 days passed before anyone was asked, and agents' finished PRs
   stayed open for weeks because no job owned them.
   Check: `python3 -B host/host-tools/kit-sla/test_kit_sla.py`; `kit-sla status`.
   A `ROOTFIX-NEEDED` run-log line nobody owns gets an agent after 2 h too: `kit-sla lead-gate` wakes the escalation
   job for it (once per line, before any budget runs out); that run fixes it (`ROOTFIX-DONE <id> <proof>`) or names an
   owner and a due date (`ROOTFIX-DUE <id> <YYYY-MM-DD> <who>: <why>`, at most 14 days; past it the ladder goes on).
   Why: lead-owned lines aged into SLA breaches with nobody acting, because only a breach woke anyone.
10. Agents' temporary host resources expire. A throwaway file or directory, a one-off unit or timer, a test cron
   monitor (slug `tmp-*`) or a probe issue an agent makes while it works is created or registered through the host tool
   [`kit-tmp`](../../host/host-tools/kit-tmp/README.md) with a TTL (24 h at most) and the agent's name; an hourly sweep
   removes what expired. Before an agent reports done it runs `kit-tmp clean --by <name>` and the Hub's status read
   (`hub-status`) shows no item it caused. Hub red is never left to the owner's eyes: an item on the Hub for 10 min
   gets a fixer through the self-heal seam (`HUB_HEAL_COMMAND`, docs/standards/hub.md), and one still there 2 h after
   it was first seen is ONE line of the owner's digest.
   Why: debris agents left (a test monitor, a stray file in an installed tree, hand-started units, probe issues) turned
   the Hub red hours after the work was reported done, and the owner saw red before any agent did.
   Check: `python3 -B host/host-tools/kit-tmp/test_kit_tmp.py`; `bun test services/hub/server/test/hub.test.ts -t heal`.

## Default table

| Class | Progress signal | Budget (learned / default) | Automatic fix | Then |
|---|---|---|---|---|
| build job running | output size | 2 x p95 run of its label, floor 5 min, cap its timeout / 30 min; and 5 min without output | cancel once | lead |
| build job sending files back (command ended) | none | 30 min | none, never cancelled | lead |
| build job queued | none | 2 x p95 wait of its label, 20-60 min / 20 min | none | lead |
| watched lock held | holder tree CPU + I/O | per lock (site config) | end an idle holder (5 min idle) | lead if busy |
| git lock file | git process in the repo | 10 min | delete | - |
| scheduled / transient unit | none | per unit glob (site config) / 3 h | none | lead |
| agent child | transcript line; tool tree CPU + I/O | 7 min silent + tool idle 5 min; 20 min silent without a tool; 2 x p95 of finished children, floor 4 h | end the idle tool | lead |
| child pool | busy slots | max - 1 | none | lead |
| background process | alive | 4 h | none | lead |
| site probe (e.g. merge train) | the probe's own state | the probe's own | the probe's `fix` command, once | lead |

## Why (prior art)

- Progress-based deadlines beside a wall-clock cap: Temporal activities have Start-To-Close plus a Heartbeat Timeout
  "to detect lost workers sooner" ([timeouts](https://docs.temporal.io/evaluate/features/timeouts-and-retries),
  [long-running activity](https://docs.temporal.io/design-patterns/long-running-activity)); Kubernetes has
  `progressDeadlineSeconds` (no progress for 10 min = failed) for rollouts
  ([Deployments](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/)) and `activeDeadlineSeconds`
  as the hard cap for Jobs ([Jobs](https://kubernetes.io/docs/concepts/workloads/controllers/job/)); systemd has
  `WatchdogSec=` keep-alives and `RuntimeMaxSec=` ([sd_notify](https://www.freedesktop.org/software/systemd/man/latest/sd_notify.html)).
- Queue and CI caps: GitHub Actions jobs default to a 360 min timeout
  ([workflow syntax](https://docs.github.com/actions/using-workflows/workflow-syntax-for-github-actions)), merge queues
  fail a check that does not report within its status-check timeout
  ([rulesets](https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)),
  Bors has `timeout_sec` ([reference](https://bors.tech/documentation/)), Buildkite marks an agent lost after 3 min
  without heartbeat ([agent lifecycle](https://buildkite.com/docs/agent/lifecycle)).
- Leases, not bare locks: a lock is a lease the holder renews (Kubernetes `Lease`: `leaseDurationSeconds` against
  `renewTime`); a holder that stops renewing may be taken over, and a paused holder is why writes need fencing
  ([Kleppmann](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)). On one host a process
  tree's CPU and I/O counters are the renewal; flock releases on death, so only a live-but-idle holder needs ending.
- Learned budgets need a floor and a cap and must learn from healthy runs only, or the tail they should catch
  widens them (SRE alerting guidance on burn rates: [workbook](https://sre.google/workbook/alerting-on-slos/)).
