---
name: kit-email
description: Use when sending transactional or marketing email.
---

# kit-email

Use when a product sends a login, receipt, licence, lifecycle or marketing mail, or changes mail provider. Rules:
`kit/core/docs/standards/appcore.md` (email). Support conversations live in the feedback service (skill
`kit-support`), not here.

## 1. Pick the transport

| Sender | Transport |
|---|---|
| Worker, transactional (login link, receipt, licence) | the platform email binding (`server/lib/send-email.ts`) |
| Bun server or bot, any mail | the mail provider (Resend) |
| Marketing, lifecycle, newsletter (any runtime) | the mail provider, from a separate sending subdomain |
| Non-production | the capture transport: mail is recorded, never sent |

SPF, DKIM and DMARC aligned on every sending domain before the first send.

## 2. Send

Code: `core/email` `sendMail()` with `cfBindingTransport`, `resendTransport` or `captureTransport` (`deliveryFor()`
picks send or capture); README there. It enforces rules 2-3 below for `category: "marketing"`.

1. Templates in source, one base layout; plain-text part always. Markdown (notes, answers, replies) goes through
   `markdownToHtml` / `markdownToText`, never into a paragraph as typed; a test asserts `hasRawMarkdown` is false
   on a rendered sample.
2. Transactional mail (login, licence, receipt) ignores marketing opt-out and suppression of marketing.
3. Marketing and lifecycle mail carry the RFC 8058 pair (`List-Unsubscribe` with an HTTPS URL and
   `List-Unsubscribe-Post: List-Unsubscribe=One-Click`), and the one-click POST endpoint unsubscribes without a
   login or a confirmation page. Preferences per category; consent recorded with time and source.
4. Bounces and complaints from the provider's webhook feed the suppression list; a suppressed address gets no
   marketing mail.
5. Track `email_sent` / `email_failed` with `email_kind` (a code), never the address.

## 3. Change provider

Export and import suppression and opt-out state BEFORE the first send on the new provider; send one login mail to a
suppressed test address to prove transactional mail still arrives.

## Not built

A newsletter tool, a second mail SaaS, two sending domains for apps that send no marketing.
