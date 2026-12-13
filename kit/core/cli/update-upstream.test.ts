// Where a repo fetches kit updates from: kit.json `upstream` (a kit handed out as files), `kit update --set-upstream`.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../gates/src/git-env.ts";
import { parseArgs } from "./src/args.ts";
import { init } from "./src/commands/init.ts";
import { update } from "./src/commands/update.ts";
import type { Ctx } from "./src/ctx.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-upstream-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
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
function writeKit(name: string, extra: Record<string, unknown>) {
  const root = join(tmp, name);
  put(root, "kit.json", JSON.stringify({ name: "acme-kit", version: "1.0.0", baseModules: ["skills"], ...extra }));
  put(root, "skills/kit-update/SKILL.md", "---\nname: kit-update\ndescription: Use when testing.\n---\n");
  put(root, "templates/product/AGENTS.md", "# __PRODUCT_NAME__\n");
  put(root, "templates/product/.kit/managed.json", JSON.stringify({ blocks: [], json: {} }));
  return root;
}
const upstreamOf = (dir: string) => JSON.parse(readFileSync(join(dir, ".kit/manifest.json"), "utf8")).kit.upstream;
const product = (kit: string, dir: string, ...more: string[]) =>
  init(
    ctx("init", "product", "--id", "acme-app", "--dir", dir, "--kit", kit, "--no-git", "--platforms", "none", ...more),
  );

test("kit.json upstream is the default of kit init; --upstream wins; unset keeps the checkout (as before)", async () => {
  const plain = writeKit("plain", {});
  const handed = writeKit("handed", { upstream: "/srv/kit/acme-kit.bundle" });
  expect((await product(plain, join(tmp, "p1"))).code).toBe(0);
  expect(upstreamOf(join(tmp, "p1"))).toBe(plain);
  expect((await product(handed, join(tmp, "p2"))).code).toBe(0);
  expect(upstreamOf(join(tmp, "p2"))).toBe("/srv/kit/acme-kit.bundle");
  expect((await product(handed, join(tmp, "p3"), "--upstream", "https://git.example.com/acme/kit.git")).code).toBe(0);
  expect(upstreamOf(join(tmp, "p3"))).toBe("https://git.example.com/acme/kit.git");
});

test("kit update --set-upstream changes only the manifest's update address", async () => {
  const dir = join(tmp, "p1");
  const before = JSON.parse(readFileSync(join(dir, ".kit/manifest.json"), "utf8"));
  const result = await update(ctx("update", "--set-upstream", "/srv/kit/next.bundle", "--dir", dir));
  expect([result.status, result.data.upstream, result.data.before]).toEqual([
    "ok",
    "/srv/kit/next.bundle",
    before.kit.upstream,
  ]);
  const after = JSON.parse(readFileSync(join(dir, ".kit/manifest.json"), "utf8"));
  expect(after).toEqual({ ...before, kit: { ...before.kit, upstream: "/srv/kit/next.bundle", upstreamChosen: true } });
});

test("--apply-pristine moves a product to the kit.json upstream of the new release, unless its owner chose one", async () => {
  const kit = writeKit("released", {});
  const git = (...args: string[]) =>
    expect(
      Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: kit, env: gitEnv() })
        .exitCode,
    ).toBe(0);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "one");
  git("tag", "acme-kit@1.0.0");
  const [plain, chosen] = [join(tmp, "p-default"), join(tmp, "p-chosen")];
  expect((await product(kit, plain)).code).toBe(0);
  expect((await product(kit, chosen, "--upstream", kit)).code).toBe(0);
  const set = await update(ctx("update", "--set-upstream", kit, "--dir", chosen));
  expect(set.code).toBe(0);
  put(
    kit,
    "kit.json",
    JSON.stringify({ name: "acme-kit", version: "1.1.0", baseModules: ["skills"], upstream: "~/k.bundle" }),
  );
  git("add", "-A");
  git("commit", "-qm", "two");
  git("tag", "acme-kit@1.1.0");
  for (const dir of [plain, chosen])
    expect((await update(ctx("update", "--apply-pristine", "--dir", dir))).code).toBe(0);
  expect(upstreamOf(plain)).toBe("~/k.bundle");
  expect(upstreamOf(chosen)).toBe(kit);
});
