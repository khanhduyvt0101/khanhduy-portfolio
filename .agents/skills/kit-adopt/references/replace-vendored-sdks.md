3. Replace vendored SDK copies with `kit/core` modules (watch SDK copies, cashbook client copies). Per copy:
   - Compare the copy with the module `kit add modules` installed:
     `git diff --no-index --stat <vendored-dir> kit/core/<module>`. A packed or built copy cannot be diffed:
     compare its version and source commit with `kit/core/<module>/UPSTREAM.json` and record a difference.
   - Equal: switch imports and dependencies to `kit/core/<module>`, delete the copy.
   - Different: write the diff as a customization line and re-apply it on the kit module before deleting
     the copy. Do not drop local changes silently.
   - A copy that also shipped a command-line tool (deviation `script-uses-vendored` lists the scripts): switch the
     script to the module's functions (`kit/core/watch/js/src/sourcemaps.ts`) and run that step against a local
     fake before the copy goes. No gate runs the deploy path, so nothing else catches it.
   - Delete `node_modules`, run `bun install`, and find one new symbol in the installed copy, so the build
     does not keep using a cached old package.
   - Check: `bun test kit/core/<module>/contract.test.ts` passes for each module touched.
   - Rollback: revert; the vendored copy returns with it.
