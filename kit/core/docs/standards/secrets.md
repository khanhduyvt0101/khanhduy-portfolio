# Standard: secrets

Applies to every credential: API keys, tokens, signing material, service keys. Signing keys and certificates of
apps (inventory, expiry, rotation, how they reach the signing host): skill `kit-app-release`.

1. There MUST be one secrets flow per runtime: hosted code gets its secrets through the hosting provider's own
   secret store, machines and local work through the company's one secrets tool or a root-only env file. A
   product MUST NOT add another store. Check the provider tool's current official docs or `--help` before use.
   Transactional email has no API key: it goes through the Worker's `EMAIL` binding (`environments.md`).
   Why: parallel secret flows drift, and nobody knows which store holds the live value.
   Check: the provider's secret listing shows the names of the pack's `wire.env` entries of kind `secret`.
   Doctor does not check that a secret is set.

2. Secret values MUST NOT be in git, prompts, agent docs, logs, command lines or unit files.
   Why: command lines are visible to other processes and kept in job history.
   Check: `git grep -n -E '(KEY|SECRET|TOKEN)=[A-Za-z0-9/+_-]{20,}'` prints nothing.

3. Scheduled jobs and services MUST load secrets from a root-only environment file that the scheduler or
   service manager reads. They MUST NOT inline values.
   Why: schedule entries are printed by the runner and stored by the scheduler, so anything inline is readable.
   Check: `bun run autopilot schedule` prints no secret value.

4. Agents MUST refer to secrets by name only. They MUST NOT print, echo or copy values, and MUST NOT read
   `.env`, `.dev.vars` or key files.
   Why: tool results stay in context and in session logs for the life of the session; a
   printed value is stored and re-sent every turn.
   Check: the agent tool's settings deny reading those files (set it per its current docs; the template's optional
   `.claude/settings.json` does it for that tool).

5. An update that touches secrets (`touches.secrets = true` in a release note) MUST stop and ask a human.
   Why: `docs/ARCHITECTURE.md` section 5.
   Check: `bun run kit update --plan --json` returns `action_required` and exit 3 for such a change.

6. A secret that was exposed (git, log, prompt, command line, session log) MUST be rotated, and the exposure
   removed at its source.
   Why: a key stays readable wherever it was stored until it is rotated.
   Check: the incident note lists the rotated key names (names only) and the date.

7. Env var names for kit services MUST be the fixed names in `naming.md` rule 4. Secret namespaces use the four
   environment names; a non-production credential never sits in a production namespace, and a credential for
   another product is the one its `fleet.json` entry names (`environments.md` rules 1, 5 and 6).
   Why: per-product names and wrappers drift into incompatible variants.
   Check: `rg -n 'WATCH_KEY|CASHBOOK_URL' packages` matches the same names as `.kit/packs/*/pack.json`.

8. Passwords and 2FA codes come from the company's password vault, never from chat. Audit provider accounts
   for keys nobody uses and delete them; a key the owner deleted is removed from every store and env file.
9. Documents shared outside the company (reports, PDFs, handoffs, store notes) name no internal repos, paths,
   hosts, machine names or private product names.
   Why (8-9): owner rules: passwords pasted in chat leak; unused keys stay live and exposed.
   Check: review; the key audit lists names only.

10. Every secret the company issues itself (a service's client secrets, API and read tokens, the forge bot token,
   generated keys) MUST have a rotation entry on the host that holds it (host-security module, `rotate.entries`):
   how a new value is issued, every place it lives, how each consumer reloads, a verify request, how the old one is
   revoked. A rotation needs no person: `install.sh rotate run <name>` changes every place, reloads, verifies the new
   value is accepted and the old one refused, and puts everything back if the new one fails before the old one is
   revoked. Secrets issued by someone else (payment, AI, store and cloud vendors) are not entries; their step is a
   `rotate.vendorSteps` line.
   Why: a leaked secret is only harmless once it is rotated, and an unwritten rotation is slow and misses consumers;
   a copy nobody listed stays on the old value and breaks later.
   Check: `install.sh rotate check` exits 0 (every place holds one value, no copy outside the listed places).

## Secret scanning

- The pre-commit hook (kit lefthook preset) scans the staged changes with the same pinned gitleaks and stops the commit
  on a finding (`gates/src/security/precommit.ts`; no scanner on the machine = a warning). `kit gate full` scans every
  commit the change adds again and fails on a finding (`gates.md`, Security check); old commits never fail a gate.
- The daily `security` job (kind default: 05:MM UTC, the minute is the product's own so a host's scans never start together) scans new commits and agent session logs (`KIT_SECURITY_LOG_DIRS`): a value in git whose
  sha256 matches a live secret of the host (`KIT_SECURITY_SECRET_HASHES`, written by the host-security module) is a
  live leak. With `KIT_SECURITY_ROTATE` set (the module's `install.sh rotate leaks`), a leaked secret that has a
  rotation entry (rule 10) is rotated at once and is one "auto-fixed" digest line with the evidence; any other live
  leak is one urgent message naming its issuer's step. Everything else is a digest line.
