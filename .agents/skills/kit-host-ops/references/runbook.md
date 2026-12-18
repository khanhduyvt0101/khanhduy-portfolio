# Runbook format (engineering.md 14)

A runbook is a reference file of the product skill `<product>-ops` (company services: the service's kit skill), one
scenario per file, at most 60 lines. Required: rollback for every deployable, restore for every stateful store. Any
other scenario becomes a runbook after it has happened once. An alert's `do:` line names its runbook.

```md
# <scenario> (<product or service>)

Trigger: <alert id or symptom that sends you here>
Check (read-only, expected result after each):
1. <command or page> -> <what healthy looks like>
Act (each step with its Verify):
1. <step>. Verify: <observable result>
Stop / rollback: <when to stop, how to undo the last step>
Escalate: <who or which digest line, with what evidence>
Last drill: <link to the drill receipt (ledger row) from the installer restore-drill or the release rollback drill>
```

`Last drill` is a link, never a dated copy; `ops-retro` lists receipts older than 180 days.
