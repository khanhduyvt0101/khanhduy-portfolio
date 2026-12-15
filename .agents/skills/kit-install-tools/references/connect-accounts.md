# Connect social accounts to the posting server: checklist for the owner

Walk the owner through one network at a time. A server has no sign-in window: every network connects through a
developer app the owner creates and owns. The posting tool's own guide (its `agents.md`, and the network guides its
MCP server ships) has the exact commands and screens; its account check names what is missing at each step.

For each network: (1) you add the account in the posting tool (network + handle), (2) the owner creates or opens
the developer app below and copies its id and secret into the tool's configure step in their own terminal (never
you), (3) the owner opens the authorize address the tool prints, approves on a device signed in to that account
and pastes back the address the browser ends on, (4) you run the tool's account check, then
`bun run kit tools doctor --json`.

## X

- [ ] Developer account at developer.x.com with the owner's own app (OAuth 2.0, read and write, callback URL as the
      tool's guide says).
- [ ] Pay-per-use API credits bought in the developer console: X charges per post through the API; with no credits,
      posting fails.
- [ ] The owner confirms the per-post API price once in the posting tool (it asks; the owner runs that step).

## Instagram, Facebook Pages (Meta)

- [ ] A Meta Business app at developers.facebook.com, left in Development mode (no app review needed for the owner's
      own accounts).
- [ ] The posting account added to the app's roles (App roles > Roles: tester or developer) and the invite accepted
      from that account. In Development mode only people with an app role can authorize it.
- [ ] Instagram: a professional (business or creator) account linked to a Facebook Page.
- [ ] Products and permissions as the tool's guide lists them; the authorize step grants them.

## Threads

- [ ] The Threads use case on a Meta app (the same Business app or its own), in Development mode.
- [ ] The Threads account added as a Threads tester on the app and the invite accepted from that
      account (the tool's guide shows where).

## TikTok

- [ ] An app at developers.tiktok.com with the Content Posting API.
- [ ] Until TikTok audits the app, posts can only be private (visible to the account alone): tell the owner before
      the first post. Public posting needs TikTok's audit of the app; that is the owner's application.

## Not supported

Reddit and LinkedIn: no connection. Do not build one; tell the owner and use another channel, or post by hand.

## Done when

`bun run kit tools doctor --json` shows, for the posting tool, `accounts: pass` (at least one connected account), and a first post
is a draft waiting for the owner's approval.
