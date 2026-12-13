// The owner's off switch for the update check (`kit update --update-check off`) survives `kit update --apply-pristine`.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../gates/src/git-env.ts";
import { parseArgs } from "./src/args.ts";
import { doctor } from "./src/commands/doctor.ts";
import { init } from "./src/commands/init.ts";
import { update } from "./src/commands/update.ts";
import type { Ctx } from "./src/ctx.ts";
import { latestReleaseDeps } from "./src/latest-release.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-update-off-"));
const realFetch = latestReleaseDeps.fetch;
const asked: string[] = [];
latestReleaseDeps.fetch = async (url) => {
  asked.push(url);
  return Response.json({ version: "9.0.0" });
};
afterAll(() => {
  latestReleaseDeps.fetch = realFetch;
  rmSync(tmp, { recursive: true, force: true });
});
const URL = "https://example.com/releases/latest.json";
const ctx = (...argv: string[]): Ctx => ({
  args: parseArgs(argv),
  json: true,
  yes: true,
  dryRun: false,
  offline: false,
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
const kitJson = (version: string) =>
  JSON.stringify({ name: "acme-kit", version, baseModules: ["skills"], latestReleaseUrl: URL });
const manifestKit = (dir: string) => JSON.parse(readFileSync(join(dir, ".kit/manifest.json"), "utf8")).kit;

test("update-check off: --check and doctor ask nothing, and the switch survives --apply-pristine; on undoes it", async () => {
  const kit = join(tmp, "kit");
  put(kit, "kit.json", kitJson("1.0.0"));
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
  expect(manifestKit(dir).latestReleaseUrl).toBe(URL);

  expect(update(ctx("update", "--update-check", "maybe", "--dir", dir))).rejects.toThrow("takes off or on");
  expect((await update(ctx("update", "--update-check", "off", "--dir", dir))).code).toBe(0);
  expect(manifestKit(dir)).toMatchObject({ latestReleaseUrl: URL, updateCheck: false });
  expect((await update(ctx("update", "--check", "--dir", dir))).data).toEqual({ checked: false, why: "off" });
  const report = await doctor(ctx("doctor", "--dir", dir));
  expect((report.data.findings as { id: string }[]).some((f) => f.id === "kit-update-available")).toBe(false);
  expect(asked).toEqual([]);

  put(kit, "kit.json", kitJson("1.1.0"));
  put(kit, "skills/kit-update/SKILL.md", "---\nname: kit-update\ndescription: Use when testing again.\n---\n");
  git(kit, "add", "-A");
  git(kit, "commit", "-qm", "two");
  git(kit, "tag", "acme-kit@1.1.0");
  const applied = await update(ctx("update", "--apply-pristine", "--dir", dir));
  expect(applied.code).toBe(0);
  expect(manifestKit(dir)).toMatchObject({ version: "1.1.0", latestReleaseUrl: URL, updateCheck: false });
  expect((await update(ctx("update", "--check", "--dir", dir))).data).toEqual({ checked: false, why: "off" });
  expect(asked).toEqual([]);

  expect((await update(ctx("update", "--update-check", "on", "--dir", dir))).code).toBe(0);
  expect("updateCheck" in manifestKit(dir)).toBe(false);
  expect((await update(ctx("update", "--check", "--dir", dir))).data).toMatchObject({ checked: true });
  expect(asked).toEqual([URL]);
});
