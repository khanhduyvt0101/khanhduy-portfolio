---
name: kit-contribute
description: Use when a kit bug is generic. Draft a report.
---

# kit-contribute

Use when a bug or gap is in the kit itself, not in the product. You cannot push to the kit's source: it arrives as
release files. You write a bug report and send it with `bun run kit feedback send`, and the fix comes back in a
release through `kit-update`.

## Rules

- Send only with `kit feedback send`. Never send mail or post anywhere else on your own.
- The report carries no secrets, keys, customer data, product names, domains or product code. Kit code and kit
  file paths are fine.
- Pass `--json` to every `kit` command; follow `next`.
- A fix that only makes sense on a stack layer the product swapped stays in the product (skill `kit-stack`).
- Keep the product's own fix until a release replaces it. Never edit text inside `kit:begin` / `kit:end` blocks.

## Steps

1. Confirm the problem is in the kit. All must be true:
   - It is in `kit/core/**`, a skill, a doc of the kit, or code a pack template generated unchanged.
   - It would occur in another product that uses the same module or pack.
   - Describing it needs no product-specific id, domain, copy or business rule.
   If any is false: fix it in the product and stop.
2. Check that it is not known: search `guide/KNOWN-LIMITS.md` and `guide/FAQ.md` in the kit folder, and
   `CHANGELOG.md` of the newest version you have (`bun run kit update --check --json` says whether a newer one
   exists). Known and fixed in a newer version: run skill `kit-update` instead and stop.
3. Reproduce it small. Best: a fresh product made with `kit init product` from the kit folder, in a scratch
   directory, plus the fewest steps that show the failure. Otherwise: the one failing command in this product.
   Verify: you can name the command and the wrong result.
4. Collect the support report: `bun run kit doctor --support` in the product. It prints the operating system, the
   Bun version, the kit version and commit, installed packs and modules, and the doctor findings. It leaves out the
   product's name and domain, env values, URLs, host and user names, and paths outside the repository. Read it
   once anyway and remove anything the user would not want to share.
5. Write the report to `.kit/support/<yyyy-mm-dd>-<topic>.md` in the product, with this template:

   ```markdown
   Subject: [kit <version>] <module or pack>: <what is wrong, one line>

   ## What I ran
   <exact command(s), from a fresh product if you could reproduce it there>

   ## What I expected

   ## What happened
   <output, trimmed to the lines that matter>

   ## Where I think the cause is
   <kit file and line, or "unknown">

   ## Fix I applied locally, if any
   <the intent in one or two sentences, then the diff of kit files only>

   ## Support report
   <output of `bun run kit doctor --support`>
   ```

6. If you fixed it locally in `kit/core/**`: add or keep one line in `.kit/customizations.md` that says what
   differs and why, and name the report file in it. Verify: `bun run kit doctor --json` has no
   `customization-undocumented` finding.
7. Send it: `bun run kit feedback send --kind bug --title "<the subject line>" --body "<the report without the
   Support report section>" --attach-doctor --json`. It prints what it will send and exits 4: read it, then run
   the same command with `--yes`. Exit 1 "not configured" or no key (exit 10): show the user the report file and
   say: send it to team@autopilotkit.dev. A feature request or a question uses `--kind feature|question` the same way.
8. After a later release: when `kit-update` brings a version whose notes cover the report, copy the kit's version
   over the local fix, delete the line from `.kit/customizations.md`, and re-run the gate.

## Stop and ask

- The problem looks like a security hole in the kit: tell the user at once, and put no exploit detail in files
  that get committed.
- The report cannot be written without product secrets or customer data.
- The local fix changes a module's public API or its contract test.

## Done when

- The report file exists, holds the template's sections and no secret, and `kit feedback send` answered `sent` or
  `queued` (or the user has it to mail).
- A local fix, if any, has its line in `.kit/customizations.md`.

Report: path of the report file, one-line subject, the feedback id, whether a local fix is in place.
