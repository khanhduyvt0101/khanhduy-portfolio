---
name: kit-reporting
description: Use when setting up or changing autopilot reports.
---

# kit-reporting

Decide where autopilot messages go and keep them short. The rules are in
`kit/core/docs/standards/reporting.md`; the code is `kit/core/autopilot/src/report.ts`. The runner writes every
message from run data. You configure sinks; you do not write a notifier.

## Rules

- Every message starts `[<product id>] <job> · <ok|needs you|failed>: ...`, has at most 6 lines and 600
  characters. Do not raise the cap to fit more text: put the text in a file and send its path.
- No change is silent, even with an agent `action`. Non-urgent bug-fix runs never message at once, and
  non-urgent failures of any job go to the daily digest as `×N`. Only urgent issues message at once (up to two per
  incident: `[<product>] urgent · <title>: agent fixing (run <id>)` or `no agent started: <why>`, then the outcome).
  Shipped releases, explicit owner actions from successful non-routine non-bug-fix jobs and spend-cap notices
  retain their separate immediate lanes.
- `needs you` is only extra spending (`needs: owner(money)`: a purchase, a paid plan, a budget raise). Every other
  ask is handed off, never `needs you`: identity, legal, destructive and device tags parse but go to the follow-up
  job like an untagged ask, and a step no agent can pass becomes an `owner-fyi:` digest line that nothing waits on.
  A form a signed-in team session can submit, or a deploy the job's own prompt orders, is the agent's to do
  (`docs/standards/autopilot.md` rule 17). One rule: `asks.ts` `waitsForOwner` (`WAITS_FOR_OWNER`).
- Agents never send messages. In a job they write `.autopilot/result.json`
  (`{"summary": "...", "action": "..."}`) and stop. Remove any "notify", "report to" or "send a message" line
  you find in a prompt.
- A channel is optional. The file log always exists: `<state>/reports/<product>.log` and one detail file per run.
- No bot token, chat id or webhook URL in the repo. Config names an environment variable; the value lives in
  the agent host's store or the scheduler's environment, entered by a human.
- Commands of chat services and agent hosts are not written here: read their current docs before each step.

## Steps

1. Ask the user once: where do they want messages (a chat they already use, a webhook, email, nowhere yet), in
   which language, and during which hours they do not want any. No answer on the channel: keep the file sink only.
   No chat tool is needed: email is a `command` sink that pipes stdin to the machine's mail sender (its docs).
2. Configure `kit.config.ts`:
   ```ts
   autopilot: { report: {
     language: "<language of the agent's two sentences>",
     quietHours: "22:00-07:00", timezone: "<IANA zone>",
     digestAt: "daily 00:05",                       // UTC; right after the quiet hours end
     sinks: [
       { type: "command", run: "<command that reads the message on stdin>" },
       { type: "webhook", urlEnv: "<ENV_NAME>" },   // JSON POST {text, content, product, job, severity}
     ],
   } }
   ```
   - `command`: how the agent host's own delivery is used. The command gets the message on stdin and
     `KIT_REPORT_PRODUCT`, `KIT_REPORT_JOB`, `KIT_REPORT_SEVERITY` in its environment. Find the host's
     "send text from a script to a chat" capability in its docs and put that command here.
     When the owner wants fewer messages, point the sink at a small host router instead: it sends at once only
     `needs you` and an unfixed `urgent` outcome (`KIT_REPORT_JOB=urgent`, severity `needs you`), and queues
     everything else keyed by `KIT_REPORT_PRODUCT` + `KIT_REPORT_JOB` (a newer message replaces the older one) for
     the owner's own scheduled summary. The runner does not change; the router lives on the host, not in the kit.
     The summary is a decision list, never a status page (`reporting.md` rule 15): asks, new problems nobody works on,
     cost increases past a set amount. Let the Hub render it (`hub-status --digest <lines.json> --json`, owner-digest.ts):
     the router passes its finished lines, the Hub adds products down, items past SLA, ONE money line and ONE autopilot
     line from its own figures, problems older than a day become one `still open` line. Evening always sent, morning
     only with an ask / new problem / money exception; fall back to the router's own layout when the Hub cannot answer. Give the router a sender check (allowed programs + message
     patterns) so a new script cannot post to the chat around it.
   - `webhook`: incoming webhooks of chat tools that take `text` or `content`.
   - `mail` (`{ type: "mail", to: "<owner address>", urlEnv: "<ENV_NAME>", secretEnv: "<ENV_NAME>" }`): one mail per
     message, JSON POST `{to, subject, text, html}` to an HTTP mail hook (the kit's `services/watch/mail-relay`
     takes exactly this); the secret travels in headers only. Prove it once with a test message to the real mailbox.
   - Other languages: `phrases: { gate_failed: "...", changed: "...", ... }` (keys: `PHRASES` in `report.ts`).
     The three severity words are not translated.
3. Recommended chat layout (when the user's chat supports topics or channels): one bot, one group, one topic per
   product and one for the fleet. Each product's `command` sink targets its own topic. Creating the bot, the
   group and the topics is a human step: put it on `.kit/human-checklist.md` with the doc link.
4. Test without waiting for a failure:
   - `bun run autopilot report digest --json` after at least one run: `data.text` is what would be sent
     (`sent: false` on a quiet day is correct).
   - Sink check: run the sink's own command by hand with a one-line test message that starts with
     `[<product id>] test · ok:` and confirm with the user that it arrived in the right place.
5. Schedule the digest: it is the last entry of `bun run autopilot schedule --json` (skill
   `kit-autopilot-setup`). Fleet digest, optional: one entry on one machine running
   `bun run autopilot report digest --fleet` from any product or the platform checkout that has the fleet topic as sink.
6. Migrating an older setup: list every place that sends a message (`rg -n 'notify|send' autopilot scripts`),
   remove them from prompts, and replace watchdog scripts' own senders by the same sink command with the same
   first-line format. Keep the old sender until one digest arrived through the new path.

## When the owner says the reports annoy

Change config, not format: too many messages -> check which outcome repeats (`bun run autopilot ledger --json`)
and fix the job, or widen `dedupeWindowH`; arriving at night -> `quietHours`; too long -> the agent's `summary` is
too long, tighten the job prompt. Do not add a second message type, an emoji scheme or a model that rewrites
reports. If the standard itself is wrong, change `reporting.md` and `report.ts` together with their test.

## Done when

- `autopilot.report` is set; no secret value is in `git diff`.
- A test message arrived where the user wants it and starts with the product id.
- The digest entry is scheduled (or the user declined a channel: say that the file log is the only output).
