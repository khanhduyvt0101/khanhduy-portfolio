// `includedToolKeys` (tools/keys.ts) reaches a product made by an older kit through `kit update`, the path an existing
// buyer takes: the manifest gets it, and `kit tools` then reads it from the product.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../gates/src/git-env.ts";
import { parseArgs } from "./src/args.ts";
import { init } from "./src/commands/init.ts";
import { update } from "./src/commands/update.ts";
import type { Ctx } from "./src/ctx.ts";
import { includedToolKeysFor } from "./src/tools/keys.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-tool-keys-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const URL = "https://licence.example/v1/included-tools";
const ctx = (...argv: string[]): Ctx => ({
  args: parseArgs(argv),
  json: true,
  yes: true,
  dryRun: false,
  offline: true,
  print: () => {},
});
const put = (root: string, path: string, content: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
};
const git = (cwd: string, ...args: string[]) =>
  expect(
    Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, env: gitEnv() }).exitCode,
  ).toBe(0);
const manifestKit = (dir: string) => JSON.parse(readFileSync(join(dir, ".kit/manifest.json"), "utf8")).kit;

test("includedToolKeys: absent until the kit names it; kit update copies it into the product's manifest", async () => {
  const kit = join(tmp, "kit");
  put(kit, "kit.json", JSON.stringify({ name: "acme-kit", version: "1.0.0", baseModules: ["skills"] }));
  put(kit, "skills/kit-update/SKILL.md", "---\nname: kit-update\ndescription: Use when testing.\n---\n");
  put(kit, "templates/product/AGENTS.md", "# __PRODUCT_NAME__\n");
  put(kit, "templates/product/.kit/managed.json", JSON.stringify({ blocks: [], json: {} }));
  git(kit, "init", "-q", "-b", "main");
  git(kit, "add", "-A");
  git(kit, "commit", "-qm", "one");
  git(kit, "tag", "acme-kit@1.0.0");
  const dir = join(tmp, "app");
  const made = await init(
    ctx("init", "product", "--id", "acme-app", "--dir", dir, "--kit", kit, "--no-git", "--platforms", "none"),
  );
  expect(made.code).toBe(0);
  expect("includedToolKeys" in manifestKit(dir)).toBe(false);
  expect(includedToolKeysFor(dir)).toBeNull();

  put(
    kit,
    "kit.json",
    JSON.stringify({ name: "acme-kit", version: "1.1.0", baseModules: ["skills"], includedToolKeys: { url: URL } }),
  );
  put(kit, "skills/kit-update/SKILL.md", "---\nname: kit-update\ndescription: Use when testing again.\n---\n");
  git(kit, "add", "-A");
  git(kit, "commit", "-qm", "two");
  git(kit, "tag", "acme-kit@1.1.0");
  const applied = await update(ctx("update", "--apply-pristine", "--dir", dir));
  expect(applied.code).toBe(0);
  expect(manifestKit(dir)).toMatchObject({ version: "1.1.0", includedToolKeys: { url: URL } });
  expect(includedToolKeysFor(dir)).toEqual({ url: URL });
});
