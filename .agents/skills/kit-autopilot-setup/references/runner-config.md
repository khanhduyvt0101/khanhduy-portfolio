2. Declare the top-level block in `kit.config.ts` (placeholders, adjust values):
   ```ts
   autopilot: {
     agent: { command: "<from kit-agent-host>", profile: "<lean host profile>", toolsets: ["terminal", "file"] },
     report: { /* kit-reporting */ },
     jobs: [ /* step 3 */ ],
   }
   ```
   Service URLs have one home, the top-level `services` key (`kit-wire-services`): the run briefing and the
   runner both read `services.watch` / `services.cashbook` (tokens: env `WATCH_WRITE_TOKEN`, `CASHBOOK_SECRET`).
   Lean profile (`autopilot.md` rule 11): create one host profile for unattended jobs with only the shell and file
   tools (read, write, patch, search), memory off, no skill index, no browser, web, plugins or connectors, and a
   system prompt that is just what the runner sends (job prompt + briefing) plus the repo `AGENTS.md`. How to make
   a profile and pick tool groups: the host's current docs. The agent command must pass `{profile}` and/or
   `{toolsets}` (comma-joined; also env `KIT_AGENT_PROFILE`, `KIT_AGENT_TOOLSETS`); map the names to the host's
   own. A job that truly needs more (a browser for `blog`) sets its own `toolsets`.
   Git host: the default PR commands are `kit forge pr create` / `kit forge pr merge`; the driver comes from the
   origin URL (`github.com` = GitHub CLI, any other host = Forgejo/Gitea API). Set `forge: { kind, url }` in
   `kit.config.ts` when the origin does not show the forge's web address (ssh on another port, a sub-path). Verify:
   `bun run kit forge auth --json` exits 0 as the runner user (Forgejo token: `KIT_FORGE_TOKEN`, or the git
   credential stored for the forge URL). Set `autopilot.pr.open` (must print the PR URL) and `autopilot.pr.merge`
   only for a host without a driver or a product's own merge wait.
