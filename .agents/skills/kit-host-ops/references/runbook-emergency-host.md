# Production host down for hours: serve from the spare machine (host)

Trigger: the production host (or its provider) is unreachable for more than the agreed limit (host-operations:
emergency host), Watch monitors down for every product on it, and the owner wants service back before it returns.
Check (read-only, expected result after each):
1. Provider status page + `ping`/`ssh` from a second network -> confirms a host or provider outage, not ours.
2. On the spare machine: `restic snapshots --latest 1 --tag vault:<store>` per store -> the newest snapshot age is
   the RPO (hourly stores: under 1 h).
3. Free RAM/disk on the spare machine and its build lanes idle (a restore under load stalls every lane).
Act (each step with its Verify):
1. One gateway owner first: a chat bot runs in exactly one place. While the main host is down its bot is down;
   in a drill stop the main host's bot before the spare one starts. Verify: the bot's leader/holder field names
   only the spare instance.
2. Restore per store, never the whole vault at once (`taskpolicy -b`/`nice`): the product's state store, its secrets
   and its git repository from the forge store (the forge is on the dead host). Verify: files present, sizes sane.
3. Build the running release from the restored repository at the sha the main host ran (`git clone` the restored
   bare repo, the product's build entry in a container of its pinned runtime). Verify: the bundle exists.
4. Run the processes in the spare machine's Linux VM (non-root containers, `cap_drop: ALL`,
   `no-new-privileges`), secrets passed by name only (`-e KEY`), never on a command line or in a world-readable file.
   Verify: the local health endpoint answers.
5. Ingress: a second connector of the SAME tunnel on the spare machine (no DNS change; the dead host's connector
   is gone, so all traffic lands here). In a drill the main connector is alive: use a separate drill tunnel and a
   drill hostname instead, never a second connector of the production tunnel (it would take live traffic).
   Verify: the public health URL answers 200 with the expected release id.
6. Outbound mail queues, the forge stays read-only, build lanes pause while production runs on the spare machine.
Stop / rollback: when the main host is back: stop the spare processes first (one owner), start the main ones,
then copy back state written on the spare machine (the DB is newer there). Drill teardown: remove containers,
drill tunnel + DNS record, and wipe the restored secrets.
Escalate: the owner, with the RPO (snapshot age), the measured time to the first 200 and what is not served.
Last drill: company repo `infra/hardening/DRILLS.md` (newest row: emergency-host drill).
