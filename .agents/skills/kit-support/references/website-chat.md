## 7. Live chat on the website

Rule: `support.md` rule 13. Module: `kit/core/support-chat/README.md`. Websites only; apps keep in-app feedback.

1. Desk side (owner's platform, the `support-desk` service, section 4b): one live chat inbox per product with the
   product's domain and `*.<domain>` as trusted domains; its UUID and secret key exist. Ask for them when missing;
   never create a second desk.
2. API: mount `supportChatResponse` on `SUPPORT_CHAT_PATH` (web pack: `packages/server/lib/support-chat.ts`, already
   mounted). Set `LIBREDESK_URL` and `LIBREDESK_INBOX_ID` as production vars and `LIBREDESK_INBOX_SECRET` as a
   production secret by name (`kit-wire-services` step 7); `ownDomain` = the product's registrable domain.
3. Sites: `<SupportChat endpoint=... userId=... consent=... />` once in the root layout of each site (web pack: the
   website root and the app's `App`), or `mountSupportChat({ endpoint })` on a static site. List routes where the
   launcher must not show (`launcher.hideOn`: checkout, editors, full-screen views); a product with its own Help
   button sets `launcher: false` and opens the chat with `data-support-chat` or `openSupportChat()`.
4. Verify on the live site after the release, desktop and phone width: the launcher covers no fixed/sticky UI and no
   link or button at the top and bottom of the key pages (`test/support-chat-e2e/overlap.ts` in the kit, or look at
   the screenshots yourself; ordinary text may scroll under it) and a test message from the
   live page reaches the desk's QA inbox (the test swaps the page's inbox id for the QA inbox's; delete its contact).
5. Answering chats: the desk's conversations are user conversations under rules 3-5; a bug found in a chat is
   linked to a bug id like a report.

## Discord support server

Discord support server: the same responder answers posts in the product's own Discord server as the product's bot
(`discord.sources` in the responder config, README "Discord support server"). Enable it per guild with the forum /
text channel ids, the bot token (env or dotenv-file key) and, for live tests, a hidden test channel + a test bot in
`testAuthors`; check with `support-chat discord check`. Old unanswered posts: `support-chat discord backlog` (dry
list), then `--run`. Team members' replies keep the bot quiet in that thread; never answer as the bot by hand there.
