# Email through the Worker email binding

Email through the Worker email binding: one real magic link delivered to the inbox (row above); one receiving mailbox
only (no Gmail/Outlook placement), no Authentication-Results header on that mailbox so SPF/DMARC results are
unproven, daily limits and bounce events unverified; inbound routing of `team@<product domain>` not set up (needs
Email Routing on the apex). Deleting the sending subdomain left its `_dmarc` TXT record behind (deleted by hand).
