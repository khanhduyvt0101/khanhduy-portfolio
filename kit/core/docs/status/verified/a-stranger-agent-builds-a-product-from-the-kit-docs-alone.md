# A stranger agent builds a product from the kit docs alone

Run 2026-12-08. A fresh container (Debian slim, Node 24, `bun` 1.4.4, `git`, Claude Code; no `python3`) held only a
clone of this repo; no other notes, skills or accounts. One owner-style prompt: build a tiny web app where users save
bookmarks with tags, set up the company layer as far as possible without accounts, stop and list what a human must
give. The agent found `README.md`, `docs/COMPANY.md` and skill `kit-bootstrap` by itself. Limits: 40 turns, a
model budget cap per run.

| Run | Kit | Turns | Wall time | Model cost (reported) | Result |
|---|---|---|---|---|---|
| 1 | latest tag (as the README says) | 22 | 3.2 min | 0.44 USD | company repo with the four services, product on the web pack with a bookmarks API + page + test, `fleet.json` entry, human checklist; product `gate full` green; company `gate full` red (2 cashbook tests need `python3`) |
| 2 | `main` with the fixes below | 22 | 3.5 min | 0.47 USD | same, on the full web skeleton (oRPC router, client app): product `gate full` green (13 steps), three autopilot jobs declared and dry-run ok, `kit doctor --fleet` clean, placeholder identity kept local; company gate red only for the documented `python3` prerequisite, reported as a human item |

Gaps found and fixed (note `0.2.0-stranger-run-docs` and the web pack server `AGENTS.md`):

- `python3` was not named as a prerequisite of the company repo gate.
- The agent read the docs on `main` but ran the code of the tag: the README now says to read the docs of the
  checkout you run.
- `kit-bootstrap` had two contradicting stop rules for an unconfirmed id, domain and stack: a one-shot run now goes
  on with `.example` placeholders, one `confirm-identity` item, and nothing outside the local repos.
- Autopilot jobs were left undeclared although nothing blocked them: they are now declared and dry-run before the
  checkpoint.
- Run 2 only: `db:generate` asks interactively when the example `note` table is replaced in one run (the agent
  needed a pseudo-terminal), and `context.db` has no D1 `batch` (one extra fix round). Both are in the server
  `AGENTS.md` now; not re-run after that change.

Not verified here: any deploy, account, DNS or mail step; the services running; a browser check of the new page;
the host runner and the operating layer (need a machine and accounts by design).
