## 6. Company mailbox (`team@<company-domain>`)

Not a user channel: vendors, app stores, the payments provider, domain and legal mail, partners
(`support.md` rule 1). Recommended tool: the Himalaya CLI, https://github.com/pimalaya/himalaya (its README is the
documentation; checked 2026-12-02). Why: one CLI for IMAP and SMTP with JSON output for agents, several accounts,
and the password read from a command (a password manager or the secret store) instead of a file.

1. Install it with the method its README gives for this OS, then read its current `--help`: commands change
   between releases, so this skill names capabilities, not flags.
2. One-time account config (IMAP and SMTP host of the mailbox provider, the address as login). The password
   comes from the vault or secret store through the tool's password-command setting; never write it into the
   config file, the repo, a prompt or a log (`secrets.md`). Ask the owner for the vault entry if it is missing.
3. Read: list and search envelopes as JSON (unread, by sender, by date), read a message without marking it seen
   when another reader may need it. Flag what needs a human; move processed mail into folders (vendors, stores,
   billing, legal) so the inbox holds only what is open.
4. A real user's mail that arrived here: forward it to the feedback service's inbound support address and
   archive the original. The answer then happens in the service (section 4), never from the mailbox.
5. Vendor or store mail that names a problem (a rejected build, a failed payout, an expiring certificate, a
   policy notice): treat it as a bug or an owner decision, not as reading material.
6. Never paste a mail body with personal data into a commit, a report, a lesson or a log: summarise with the
   sender's organisation and the subject topic.
