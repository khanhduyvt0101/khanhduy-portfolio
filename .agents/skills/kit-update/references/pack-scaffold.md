# Pack scaffold files between two kit versions

Files a pack template generated under `packages/**` (for example `packages/ios/scripts/env.sh`, `archive.sh`,
`upload.sh`) belong to the product: `kit update` never syncs them and never lists them under `customized`. The plan
reaches them only through change notes of class `scaffold` / `platform` (`data.left.changes`). When a note's intent
names template files, or you want to see everything a pack changed, compare the template between the two refs
yourself. No kit command does this.

1. Refs: installed = `.kit/manifest.json` `kit.commit` (version `kit.version`); target = the clone the plan made,
   `.kit/cache/upstream/<target version>/` (or `.kit/cache/upstream/ref/` with `--to`). That clone has full history;
   read it only, never edit it.
2. Template path per pack: `packs/<pack>/template/<key>/` (tags before the lanes layout: `platforms/<pack>/template/
   <key>/`). Its place in the product: `.kit/manifest.json` `platforms.<pack>.paths.<key>` (default: the pack's
   `pack.json` `packages.<key>.default`, e.g. `packages/ios`). A pack whose `pack.json` `extends` names a layer
   also installs `packs/layers/<layer>/template/` into the same package (e.g. `swift-app` for ios and mac: shared
   scripts and sources moved there from the pack template).
3. List what changed, with renames, under every path at once:

   ```sh
   cd .kit/cache/upstream/<target version>
   git diff -M --stat <installed commit> HEAD -- packs/<pack>/template platforms/<pack>/template packs/layers/<layer>
   ```

   Then read one file's change with the same range and the file's path.
4. Per changed file: compare `theirs` (the target's template file) with the product's file. Template files carry
   tokens (`__PRODUCT_ID__`, `__PRODUCT_MODULE__`, `__BUNDLE_ID__`, ...) that `kit add platform` replaced; read past
   them. Re-apply what a listed note's intent asks in the product's own style; a change no note covers is
   optional. Record each deliberate difference in `.kit/customizations.md`.
5. Close each note as usual (`--done <id>` or `--skip <id> --reason ...`).

`kit map` writes `.kit/map.md`, a generated file: the product template ignores it (`/.kit/map.md` in `.gitignore`,
since `0.2.22`). A product made before that adds the line itself; never commit the map.
