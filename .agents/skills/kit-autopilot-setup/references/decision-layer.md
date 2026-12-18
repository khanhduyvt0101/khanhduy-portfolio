- Decision layer (`security.md`): the runner decides each run's trust from what it reads and picks its profile; a
  run fed by outsiders' text merges only clean and its asks never get the operator session. Never widen a job's
  `inputs` or `protectedPaths: []` to get a merge through; a held PR (`held: decision deny`) is fixed on its PR.
  Such a run's gate sees allow-listed variables only: a gate step that needs another (never a token) is named in
  `autopilot.security.treeEnv`; a custom `pr.open`/`pr.merge` names `{branch}`/`{url}` (it runs outside the worktree)
  and a custom `pr.merge` passes `{head}` (the decided sha) to the forge.
  Reader sessions (support research) run only in the OS sandbox: on the host set `KIT_SANDBOX_RELAY` (the model
  credential file; write it with `autopilot sandbox relay init --provider claude-plan|anthropic|openai`, which reads
  the login from the provider's env var or stdin and never prints it) and `KIT_AGENT_CONTAINED` (a Claude Code or Codex driver), run the runner as root, and check with
  `autopilot sandbox check`; `sandbox_unavailable` / `no_contained_host` runs mean one of those is missing.
  Every contained run (bugfix, feature, support, growth, ...) runs in the same sandbox, gate and fix rounds included
  (security.md rule 13; no enforcing host = skipped). A kind this host or product cannot box yet (a credentialed
  API, a gate that needs host tools) goes in `KIT_CONTAINED_UNBOXED=<kinds>` (host.env or the product's
  autopilot.env; `*` = all; `job:<id>` = one job, with its reason in a comment): those runs keep the old path and
  each is a digest line. In the box there is no network
  but the model relay and the job's `sandbox.hosts`: device lanes, dependency changes and `merge: controller` jobs
  end held on their PR.
  A job that must act outside (send a mail, update a store listing) declares typed effects (`effects` in the job,
  security.md rule 21): the session writes `.autopilot/effects.json`, the runner checks it and runs the declared
  command with the credentials after the run. Do not write a wrapper: `kit/core/autopilot/scripts/effect.ts` (run it
  as `bun "$KIT_REPO_DIR/kit/core/autopilot/scripts/effect.ts" ...`, the main checkout) has `mail --policy <file>` (a
  mail only to the operator's allow list, or a reply to the sender of an inbox message the operator's lookup vouches
  for; opt-outs, caps, log), `ledger append|read|guard` (records such as an outreach list: immutable fields, state
  moves, address on the page's domain; `read` for the prefetch with constrained fields only; `guard` sends only to
  the address a queued record holds) and `argv -- <tool> <verb> {field:type}` (an existing CLI, no shell). Repeatable
  ops (a pause, a status change) take `key: [..., "$day"]`. A reply job (answer inbox mail) sets the policy's
  `replyLookup` to `effect.ts mailbox lookup --account <a>` and reads the inbox through the prefetch
  `effect.ts mailbox list --account <a> --domains ... --handled <ledger> --key messageId` (the session replies with
  `in_reply_to` (the effect field; `inReplyTo` in the tool) = a listed `messageId` whose `replyable` is true; it never reads the mailbox itself).
  A job whose session needs a credentialed API mid-run (paid keyword data) lists it in `sandbox.services` (url, auth
  env names, allowed endpoints, caps; security.md rule 22); the session calls `$KIT_SERVICE_<ID>_URL<path>`.
  A gate step that works only outside the box (a host file, a host user, FUSE) goes in
  `autopilot.security.hostSteps`: a boxed change touching its inputs is held, never run outside.
  A boxed job reaches only what its `sandbox` lists: `hosts` (public web, kinds growth/blog default `*`) and
  `prefetch` (a command the runner runs before the session with its own credentials; its output reaches the prompt as
  data). Put credentialed reads (Watch queries, Search Console exports, host state) in `prefetch`, never a token in
  the box; a job with hosts gets aggregates and ids there, not private user text (`security.md` rules 15, 20).
  An untrusted change merges only after a second check: `autopilot.security.secondCheck` (a command) or, unset, a
  reader review in that sandbox (needs `KIT_AGENT_CONTAINED` + relay); with neither, every such PR is held. Without the
  sandbox, a tool-less model call works as the command: `bun kit/core/autopilot/scripts/second-check.ts --diff
  {diff_file} --model <id> --key-env <NAME>` (the key only in the runner's environment). Its
  secret scan needs the pinned gitleaks on the host (`bun kit/core/gates/src/security/tools.ts install`).
