# kit-bootstrap: company identity, the forge, and the branch without a platform repo

Detail of steps 0 and 2 of `../SKILL.md` and of its "No platform repo" branch.

## Step 0: company identity and the forge (once per company)

Company identity, once per company (skip when the platform repo records it). No platform repo yet: follow
`kit/core/docs/COMPANY.md` (`docs/COMPANY.md` in a kit checkout) steps 0-3 first. Ask the user for the company domain;
it can be bought at the DNS host or elsewhere and pointed at it. Human items: the domain's DNS is at the DNS
host; a real mailbox `team@<company-domain>` exists (any provider); every account the company opens (hosting,
git host, payments, stores) is registered with that address. Each product domain later lives in the same
hosting account, routes `team@<product-domain>` to the company mailbox and is onboarded for sending
(`STACK.md`, Email and Company email). Read the host's current docs for the steps. Check: `kit.company.ts`
has the domain and `legal.supportEmail` is that address.
Forge, early (a new company sets it up right after the company repo, before any product): skill `kit-forge`
"Set up" installs the company's own Forgejo from the company repo `infra/forgejo`; every new repo is created there.
GitHub only if the owner chooses it (record the swap) or as a publish mirror. Check: in the company repo
`bun run kit forge repo info --json` answers.

## Step 2: what else the stack answer covers

Demo videos and marketing or social posting have included, optional tools (`STACK.md`, Operations;
`kit/core/docs/INCLUDED-TOOLS.md`): offer them, never force them; if the user wants one, follow skill
`kit-install-tools` (`kit tools add <name>`).
UI: follow skill `kit-ui` for every screen, page and email.
Storage: create a database or bucket only when the code needs it, and index what queries filter on
(`kit/core/docs/standards/storage.md`).

## No platform repo (one web product, nothing self-hosted)

Take this branch only when the user asks for one product without a company repo, a forge of their own or the
kit's services. Then, in the steps below:

- Step 0: skip the company repo and the forge. Still ask for the domain and a support address; put them in the plan.
- Step 1: the id is a stable slug of the user's choice; there is no `fleet.json` to check it against.
- Step 4: `--platforms web`. Push to the git host the user names, or keep the repo local; protect the default
  branch only where `bun run kit forge repo info --json` answers. On such a host (GitHub too) `kit doctor` warns
  `forge-protection` until the default branch requires the status `kit/gate-full`: add that rule in the repo's
  branch protection (a human step: repo settings), and from then on every pull request needs `bun run kit gate full`
  run on its pushed head (it posts the status) or `kit forge pr merge`; skill `kit-forge`, "Protection and merges".
  Left unprotected, the warning stays and says so; nothing else depends on it.
- Steps 7 and 8: skip (no fleet entry, no service to wire). `kit doctor` runs without `--fleet`.
- Steps 11 and 16: declare and dry-run the autopilot jobs as written; with no git host a job uses `merge: "none"`.
- Done when: the watch event does not apply; every other line does.
- Later, to add a service, the hub or the company repo: `kit/core/docs/COMPANY.md`, one piece at a time, then
  steps 7 and 8.
