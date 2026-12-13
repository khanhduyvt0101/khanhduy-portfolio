// Version tags and `kit update --to <branch|commit>`: a product moving to a newer version still gets the notes its
// old version received after its commit, and `--to main|<sha>` fetches exactly that commit of the upstream.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { git, isLocalUpstream } from "./src/git.ts";
import { fetchKit, fetchRef, loadKit, upstreamVersions } from "./src/kitsource.ts";
import type { Manifest } from "./src/manifest.ts";
import { buildPlan } from "./src/plan.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-versions-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const note = (id: string) => ({
  id,
  title: id,
  class: "core",
  modules: ["cli"],
  platforms: [],
  intent: "x",
  why: "y",
  verify: [],
  risk: "low",
  touches: { db: false, env: false, secrets: false },
  optIn: false,
});

const kitDir = join(tmp, "kit");
const put = (path: string, text: string) => {
  mkdirSync(join(kitDir, path, ".."), { recursive: true });
  writeFileSync(join(kitDir, path), text);
};
const run = (...a: string[]) => expect(git(["-c", "user.email=t@t", "-c", "user.name=t", ...a], kitDir).ok).toBe(true);
const commit = (msg: string) => {
  run("add", "-A");
  run("commit", "-qm", msg);
  return git(["rev-parse", "HEAD"], kitDir).out;
};

// 1.0.0 tagged at `first`; a branch merged after the tag adds a 1.0.0 note; then 1.1.0 opens with its own note.
mkdirSync(kitDir, { recursive: true });
put("kit.json", JSON.stringify({ schema: 1, name: "kit", version: "1.0.0" }));
put("core/cli/a.ts", "a\n");
put("releases/1.0.0/notes/1.0.0-old.json", JSON.stringify(note("1.0.0-old")));
run("init", "-q", "-b", "main");
const first = commit("one");
run("tag", "kit@1.0.0");
put("releases/1.0.0/notes/1.0.0-late.json", JSON.stringify(note("1.0.0-late")));
commit("late note in the tagged version");
put("kit.json", JSON.stringify({ schema: 1, name: "kit", version: "1.1.0" }));
put("releases/1.1.0/notes/1.1.0-new.json", JSON.stringify(note("1.1.0-new")));
const head = commit("open 1.1.0");

const product = join(tmp, "product");
mkdirSync(product, { recursive: true });
const manifest = {
  schema: 1,
  kind: "product",
  kit: { version: "1.0.0", upstream: kitDir, tagPrefix: "kit@", commit: first },
  product: { id: "demo", name: "Demo" },
  modules: {},
  platforms: {},
  changes: { applied: [], skipped: {} },
} as unknown as Manifest;

test("1.0.0 -> 1.1.0 also plans the 1.0.0 notes added after the installed commit", () => {
  const plan = buildPlan(product, manifest, loadKit(kitDir));
  expect(plan.releases).toEqual(["1.0.0", "1.1.0"]);
  expect(plan.changes.map((c) => c.id)).toEqual(["1.0.0-late", "1.1.0-new"]);
});

test("--to main / --to <sha> fetch that commit of the upstream; an unknown ref is refused", () => {
  const origin = { upstream: kitDir, tagPrefix: "kit@" };
  const main = fetchRef(product, origin, "main", false);
  expect([main.commit, main.version]).toEqual([head, "1.1.0"]);
  const pinned = fetchRef(product, origin, first, false);
  expect([pinned.commit, pinned.version]).toEqual([first, "1.0.0"]);
  expect(() => fetchRef(product, origin, "no-such-branch", false)).toThrow("no such branch or commit");
  expect(() => fetchRef(product, origin, "--upload-pack=x", false)).toThrow("not a version, branch or commit");
});

test("an upstream that is a git bundle file: tags are read, a version and --to main are fetched and planned", () => {
  const bundle = join(tmp, "kit.bundle");
  run("tag", "kit@1.1.0");
  run("bundle", "create", "-q", bundle, "--all");
  const buyer = join(tmp, "from-bundle");
  mkdirSync(buyer, { recursive: true });
  for (const upstream of [bundle, pathToFileURL(bundle).href]) {
    const origin = { upstream, tagPrefix: "kit@" };
    expect(upstreamVersions(origin)).toEqual(["1.0.0", "1.1.0"]);
    rmSync(join(buyer, ".kit"), { recursive: true, force: true });
    const latest = fetchKit(buyer, origin, "1.1.0", false);
    expect([latest.commit, latest.version]).toEqual([head, "1.1.0"]);
    const plan = buildPlan(buyer, { ...manifest, kit: { ...manifest.kit, upstream } }, latest);
    expect(plan.changes.map((c) => c.id)).toEqual(["1.0.0-late", "1.1.0-new"]);
    expect(fetchRef(buyer, origin, "main", false).commit).toBe(head);
  }
});

test("an upstream ~/<path> is read from the user's home directory, offline too", () => {
  const home = process.env.HOME;
  process.env.HOME = tmp; // the bundle of the test above is at <tmp>/kit.bundle
  try {
    const origin = { upstream: "~/kit.bundle", tagPrefix: "kit@" };
    expect(isLocalUpstream(origin.upstream)).toBe(true);
    expect(upstreamVersions(origin)).toEqual(["1.0.0", "1.1.0"]);
    const buyer = join(tmp, "from-home");
    mkdirSync(buyer, { recursive: true });
    expect(fetchKit(buyer, origin, "1.1.0", true).version).toBe("1.1.0");
    expect(fetchRef(buyer, origin, "main", true).commit).toBe(head);
    expect(isLocalUpstream("~user/kit.bundle")).toBe(false); // only the current user's home
  } finally {
    process.env.HOME = home;
  }
});
