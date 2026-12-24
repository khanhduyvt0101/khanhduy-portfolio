import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blogImageCommand, resolveSettings } from "./src/config.ts";
import { buildPrompt } from "./src/prompt.ts";

const here = import.meta.dir;

// Standard blog.md rule 7: config, else environment, else the host file; "" = none; absent never fails a run.
test("blog image command: config > env > host file; empty means none", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-blog-"));
  const hostEnv = join(dir, "host.env");
  writeFileSync(hostEnv, "# host policy\nKIT_GATE_OFFLOAD=x\nKIT_BLOG_IMAGE_CMD='acme-images --site demo'\n");
  expect(blogImageCommand(undefined, { KIT_HOST_ENV: hostEnv })).toBe("acme-images --site demo");
  expect(blogImageCommand(undefined, { KIT_HOST_ENV: hostEnv, KIT_BLOG_IMAGE_CMD: "from-env" })).toBe("from-env");
  expect(blogImageCommand("from-config", { KIT_HOST_ENV: hostEnv, KIT_BLOG_IMAGE_CMD: "x" })).toBe("from-config");
  expect(blogImageCommand("", { KIT_HOST_ENV: hostEnv })).toBeNull();
  expect(blogImageCommand(undefined, { KIT_HOST_ENV: hostEnv, KIT_BLOG_IMAGE_CMD: "" })).toBeNull();
  expect(blogImageCommand(undefined, { KIT_HOST_ENV: join(dir, "missing") })).toBeNull();
});

test("blog prompt: a blog run names the image command or the no-command fallback; other jobs do not", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-blog-"));
  const env = { KIT_HOST_ENV: join(dir, "none"), KIT_AUTOPILOT_STATE: join(dir, "state") };
  const raw = {
    autopilot: {
      product: "acme",
      jobs: [
        { id: "blog", kind: "blog" },
        { id: "bugfix", kind: "bugfix" },
      ],
    },
  };
  const parts = { runId: "R1", briefing: "", deadline: Date.now() + 3600_000 };
  const off = resolveSettings(raw as never, dir, env);
  const blog = off.jobs.find((j) => j.kind === "blog");
  const bugfix = off.jobs.find((j) => j.kind === "bugfix");
  if (!blog || !bugfix) throw new Error("jobs missing");
  expect(buildPrompt(off, blog, parts)).toContain("- blog image command: none on this host");
  const on = resolveSettings(raw as never, dir, { ...env, KIT_BLOG_IMAGE_CMD: "acme-images" });
  const prompt = buildPrompt(on, blog, parts);
  expect(prompt).toContain("- blog image command: `acme-images` (usage: `acme-images --help`");
  expect(buildPrompt(on, bugfix, parts)).not.toContain("blog image command");
  // a boxed run never gets the command: it writes a brief the runner makes the images from (rule 10)
  expect(buildPrompt(on, blog, { ...parts, boxed: true })).toContain("- blog images: none in a boxed run");
  const dirs = { autopilot: { ...raw.autopilot, blog: { imageDirs: ["site/content/blog/"] } } };
  const boxed = buildPrompt(resolveSettings(dirs as never, dir, { ...env, KIT_BLOG_IMAGE_CMD: "acme-images" }), blog, {
    ...parts,
    boxed: true,
  });
  expect(boxed).toContain("made by the RUNNER");
  expect(boxed).toContain("`site/content/blog/`");
  expect(boxed).not.toContain("acme-images");
});

test("blog template: the week's new post first, topic from the queue, images through the host command", () => {
  const prompt = readFileSync(join(here, "prompts", "blog.md"), "utf8");
  expect(prompt.length).toBeLessThan(6 * 1024);
  for (const part of [
    "docs/seo/keywords.json",
    "**blog task**",
    "never guess a keyword",
    "without it the runner stops the post",
    '`status: "used"`, `used_by: "<slug>"`',
    "keyword queue empty",
    "position 8-30",
    "never generated",
    "Exit 75",
    "check POST_DIR --publish",
  ])
    expect(prompt).toContain(part);
  expect(prompt).toMatch(/this never fails\s+the run/);
  expect(prompt).not.toMatch(/refresh before new|new posts per site per\s+month/);
});
