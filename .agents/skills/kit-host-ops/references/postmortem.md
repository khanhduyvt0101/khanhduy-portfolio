# Postmortem format (engineering.md 13)

Required only for a material incident: a user-facing production outage over 15 minutes; a release or rollback with
downtime over 60 s; data loss; a wrong charge; a security event; a failed rollback; an issue reopened after 2 fixes;
a kit change that broke more than one product.

The fixing run or the follow-up job writes `docs/incidents/<yyyy-mm-dd>-<slug>.md` in the affected repo (the
platform repo when fleet-wide), at most 40 lines. Blameless: name systems and commits, never an agent or a person.
No personal data or secrets.

```md
# <yyyy-mm-dd> <one-line title>

Impact: <users affected, minutes, money>
Detection: <how it was noticed; alert, user report, digest>
Timeline (UTC):
- hh:mm <event>            (at most 8 lines)
Cause: <root cause, or `unknown`>
Recovery: <what restored service, with proof: health check, drill receipt, commit>
Actions:
- <issue id> <what>        (at most 3, each a tracked issue; prose-only actions are invalid)
Lesson: <one imperative line with its reason>
```

The weekly `ops-retro` lists material incidents without a file and open actions.
