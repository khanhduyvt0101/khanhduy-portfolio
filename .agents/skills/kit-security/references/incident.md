# Incident response and disclosure (app-security rows 46-47)

## Contain (minutes)
1. Rotate the exposed secret through its `rotate` entry (or the vendor console); revoke sessions of affected users
   (delete their session rows).
2. Pull the release: `kit release` rollback to the previous version.
3. Keep evidence even if Watch is down: copy the relevant journal lines and request ids to the incident file.

## Scope, restore, notify
- Scope from logs and the audit events: which users, data classes (`docs/data.md`) and time window.
- Restore from the vault when data was changed or lost; re-apply the deletion log after the restore.
- Notify affected users and, where law requires, the authority, within the legal deadline; the owner signs off.
- Add the attack as a test before closing.
- Write the postmortem (`docs/incidents/<yyyy-mm-dd>-<slug>.md`, format in skill `kit-host-ops`).

## Disclosure
`/.well-known/security.txt` from the kit value; reports arrive at the support desk and become an issue with the
`security` label; no bounty.

## Timed drill (once per product wave, and after the runbook changes)
Pick one scenario (a leaked API key, a compromised account, abuse of a paid endpoint), start a timer, and run
Contain on staging or with a test secret: rotate, revoke, pull a release, keep the evidence. Record in
`docs/incidents/drills.md`: date, scenario, minutes to contain, what was missing; fix the runbook or the tooling
gap in the same week. A drill that needed a step nobody had written down counts as failed.
