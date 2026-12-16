// The licence extension point: off without configuration (nothing printed, written or sent), and when a kit
// configures it: check states, cache windows, the notice blocks, and init / update / doctor refusing.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "./src/args.ts";
import { doctor } from "./src/commands/doctor.ts";
import { init } from "./src/commands/init.ts";
import { license, NOTICE_FILES } from "./src/commands/license.ts";
import { update } from "./src/commands/update.ts";
import type { Ctx } from "./src/ctx.ts";
import { walk } from "./src/fsx.ts";
import { licenceTrustDeps, licenceTrustFile, rememberLicenceOrigin } from "./src/licence-trust.ts";
import {
  checkLicense,
  type LicenseConfig,
  licenseConfigProblems,
  licenseDeps,
  refreshLicense,
  settleLicenseRefresh,
} from "./src/license.ts";
import { KitError, type Result } from "./src/result.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-lic-"));
const saved = { env: { ...process.env }, deps: { ...licenseDeps }, trust: { ...licenceTrustDeps } };
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  for (const name of ["KIT_LICENSE_KEY", "KIT_LICENSE_CACHE", "XDG_CONFIG_HOME"]) {
    if (saved.env[name] === undefined) delete process.env[name];
    else process.env[name] = saved.env[name];
  }
  Object.assign(licenseDeps, saved.deps);
  Object.assign(licenceTrustDeps, saved.trust);
});

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const CONFIG: LicenseConfig = {
  validateUrl: "https://licence.example.com/v1/customer-portal/license-keys/validate",
  organizationId: "org_acme",
  notice: "Acme Kit needs a licence. Run `bun run kit license check`; buy one at https://example.com/buy.",
  purchaseUrl: "https://example.com/buy",
  productNotice: "- kit core in this repo is licensed to order {order}",
};

let now = Date.parse("2026-01-01T00:00:00Z");
let calls: { url: string; body: string }[] = [];
const granted = () => Response.json({ id: "lk_1", status: "granted", order_id: "ord_1" });
let answer: () => Response = granted;
// The licence server of CONFIG is the one built into this test's kit (an edition pins its own in licence-pin.json);
// the user's trust file lives in a scratch home, never the real one.
let home = "";
beforeEach(() => {
  calls = [];
  answer = granted;
  home = mkdtempSync(join(tmp, "home-"));
  licenceTrustDeps.home = () => home;
  licenceTrustDeps.pinned = () => ["https://licence.example.com"];
  licenseDeps.now = () => now;
  licenseDeps.fetch = async (url, request) => {
    calls.push({ url, body: String(request.body) });
    return answer();
  };
});

const put = (root: string, path: string, content: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
};
const snapshot = (root: string) =>
  Object.fromEntries(walk(root).map((file) => [file, readFileSync(join(root, file), "utf8")]));
const ctx = (...argv: string[]): Ctx => ({
  args: parseArgs(argv),
  json: true,
  yes: false,
  dryRun: false,
  offline: argv.includes("--offline"),
  print: () => {},
});
async function refused(run: Promise<Result>): Promise<KitError> {
  const error = await run.then(
    () => null,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(KitError);
  return error as KitError;
}

/** A kit checkout with the places a notice goes and one product template; `kit.json` without a licence. */
function writeKit(root: string) {
  const kitJson = { name: "acme-kit", version: "1.0.0", baseModules: ["autopilot", "skills"] };
  put(root, "kit.json", JSON.stringify(kitJson));
  put(root, "AGENTS.md", "# The kit\n\nRules.\n");
  put(root, "CLAUDE.md", "@AGENTS.md\n");
  put(root, "README.md", "# acme-kit\n\nWhat it is.\n");
  for (const file of NOTICE_FILES.filter((name) => name.startsWith("skills/")))
    put(
      root,
      file,
      `---\nname: ${file.split("/")[1]}\ndescription: Use when testing.\n---\n\n# skill\n\n1. Step one.\n`,
    );
  put(root, "core/autopilot/prompts/_shared.md", "## Rules of every run\n\n- Decide yourself.\n");
  put(
    root,
    "templates/product/AGENTS.md",
    "# __PRODUCT_NAME__\n\n<!-- kit:begin rules -->\n- Green only.\n<!-- kit:end rules -->\n",
  );
  put(root, "templates/product/.kit/managed.json", JSON.stringify({ blocks: ["AGENTS.md"], json: {} }));
  return kitJson;
}
const product = (kit: string, dir: string) =>
  init(ctx("init", "product", "--id", "acme-app", "--dir", dir, "--kit", kit, "--no-git", "--platforms", "none"));

test("no licence configuration: no check, no request, no file changed, and a product without a trace of it", async () => {
  const kit = join(tmp, "plain-kit");
  writeKit(kit);
  const before = snapshot(kit);
  delete process.env.KIT_LICENSE_KEY;

  for (const sub of ["check", "notice"]) {
    const result = await license(ctx("license", sub, "--write", "--dir", kit));
    expect([result.code, result.human, result.data.required]).toEqual([0, "no licence required", false]);
  }
  expect(await checkLicense(kit, null)).toEqual({ state: "not-required", reason: "no licence required" });
  expect(snapshot(kit)).toEqual(before);

  const dir = join(tmp, "plain-product");
  expect((await product(kit, dir)).code).toBe(0);
  const files = snapshot(dir);
  // Every generated file is the kit's source byte for byte (the template after token replacement).
  expect(files["AGENTS.md"]).toBe("# acme-app\n\n<!-- kit:begin rules -->\n- Green only.\n<!-- kit:end rules -->\n");
  expect(files[".agents/skills/kit-update/SKILL.md"]).toBe(before["skills/kit-update/SKILL.md"]);
  expect(files["kit/core/autopilot/prompts/_shared.md"]).toBe(before["core/autopilot/prompts/_shared.md"]);
  expect(Object.keys(files).filter((file) => /licen[sc]e/i.test(`${file}\n${files[file]}`))).toEqual([]);
  expect((await update(ctx("update", "--plan", "--dir", dir, "--kit", kit))).data.upToDate).toBe(true);
  expect(calls).toEqual([]);
});

test("check: valid, no key, not valid, another order, unreachable; 24 h cached, 30 days offline; sends key and organization only", async () => {
  const root = join(tmp, "states");
  const env = { KIT_LICENSE_KEY: "ACME-KEY-1", KIT_LICENSE_CACHE: join(tmp, "states-cache.json") };
  const check = (extra: Partial<typeof env> = {}, offline = false) =>
    checkLicense(root, CONFIG, { env: { ...env, ...extra }, offline });

  expect((await check({ KIT_LICENSE_KEY: "" })).state).toBe("no-key");
  expect(calls).toEqual([]);

  expect(await check()).toMatchObject({ state: "valid", source: "server", order: "ord_1" });
  expect(calls).toEqual([
    { url: CONFIG.validateUrl, body: JSON.stringify({ key: "ACME-KEY-1", organization_id: "org_acme" }) },
  ]);
  // The cache never holds the key or the response, only a hash and the compared field.
  const cache = readFileSync(env.KIT_LICENSE_CACHE, "utf8");
  expect(cache).not.toContain("ACME-KEY-1");
  expect(cache).not.toContain("lk_1");

  now += HOUR / 2;
  expect(await check()).toMatchObject({ state: "valid", source: "cache" });
  await settleLicenseRefresh();
  expect(calls.length).toBe(1);

  // Past 24 h the server is asked again; unreachable (or --offline), the last good answer counts for 30 days.
  now += 2 * DAY;
  answer = () => {
    throw new TypeError("fetch failed");
  };
  expect(await check()).toMatchObject({ state: "valid", source: "stale-cache" });
  expect(await check({}, true)).toMatchObject({ state: "valid", source: "stale-cache" });
  answer = () => new Response("busy", { status: 503 });
  now += 27 * DAY;
  expect(await check()).toMatchObject({ state: "valid", source: "stale-cache" });
  now += DAY;
  expect((await check()).state).toBe("unreachable");
  expect((await check({ KIT_LICENSE_KEY: "ACME-KEY-2" })).state).toBe("unreachable");

  answer = () => Response.json({ order_id: "ord_1" });
  put(root, ".kit/license.json", JSON.stringify({ order: "ord_1", plan: "solo" }));
  expect((await check()).state).toBe("valid");
  put(root, ".kit/license.json", JSON.stringify({ order: "ord_2" }));
  expect(await check()).toMatchObject({ state: "other-order" });

  now += 8 * DAY;
  answer = () => Response.json({ error: "ResourceNotFound" }, { status: 404 });
  expect((await check()).state).toBe("invalid");
  // A key the server refused is forgotten: no grace period afterwards.
  answer = () => new Response("busy", { status: 503 });
  expect((await check()).state).toBe("unreachable");
});

test("provider-neutral: no organization sends only the key; `valid` turns a 200 that says no into not valid", async () => {
  const root = join(tmp, "neutral");
  const env = { KIT_LICENSE_KEY: "ACME-KEY-9", KIT_LICENSE_CACHE: join(tmp, "neutral-cache.json") };
  const { organizationId: _, ...rest } = CONFIG;
  const config: LicenseConfig = { ...rest, match: { order: "order" }, valid: { path: "valid", values: ["true"] } };
  answer = () => Response.json({ valid: true, key_id: "key_9", order: "ord_9", expires_at: null });
  expect(await checkLicense(root, config, { env })).toMatchObject({ state: "valid", source: "server", order: "ord_9" });
  expect(calls).toEqual([{ url: CONFIG.validateUrl, body: JSON.stringify({ key: "ACME-KEY-9" }) }]);

  // A 200 whose `valid` is false (or missing) is not valid, and the cached good answer is dropped.
  now += 8 * DAY;
  answer = () => Response.json({ valid: false });
  expect((await checkLicense(root, config, { env })).state).toBe("invalid");
  answer = () => new Response("busy", { status: 503 });
  expect((await checkLicense(root, config, { env })).state).toBe("unreachable");
  answer = () => Response.json({ status: "granted" });
  expect((await checkLicense(root, { ...config, valid: { path: "status", values: ["granted"] } }, { env })).state).toBe(
    "valid",
  );
  expect((await checkLicense(root, config, { env: { ...env, KIT_LICENSE_CACHE: join(tmp, "n2.json") } })).state).toBe(
    "invalid",
  );
  expect(licenseConfigProblems({ ...config, valid: { path: "valid", values: [] } })).toEqual([
    "license.valid must be { path, values: [text, ...] }",
  ]);
  expect(licenseConfigProblems({ ...config, organizationId: "" })).toEqual([
    "license.organizationId must be a non-empty string when set",
  ]);
  expect(licenseConfigProblems(config)).toEqual([]);
});

test("cache rules: 24 h fresh, background re-check after an hour, a refusal ends the cache at once", async () => {
  const root = join(tmp, "rules");
  const env = { KIT_LICENSE_KEY: "ACME-KEY-R", KIT_LICENSE_CACHE: join(tmp, "rules-cache.json") };
  const check = (offline = false) => checkLicense(root, CONFIG, { env, offline });
  const settled = async () => {
    await settleLicenseRefresh();
    return calls.length;
  };
  const checkedAt = () => Object.values(JSON.parse(readFileSync(env.KIT_LICENSE_CACHE, "utf8")).entries)[0];

  expect(await check()).toMatchObject({ state: "valid", source: "server" });
  // Under an hour: the cache answers and nothing is sent.
  now += 50 * 60 * 1000;
  expect(await check()).toMatchObject({ state: "valid", source: "cache" });
  expect(await settled()).toBe(1);

  // Over an hour: the cache still answers now, and one background request renews it (one per key per process).
  now += 2 * HOUR;
  const before = checkedAt();
  expect(await check()).toMatchObject({ state: "valid", source: "cache" });
  expect(await check()).toMatchObject({ state: "valid", source: "cache" });
  expect(await settled()).toBe(2);
  expect(checkedAt()).not.toEqual(before);

  // --offline never sends, also not in the background, and keeps the good answer for its 24 h.
  now += 23 * HOUR;
  expect(await check(true)).toMatchObject({ state: "valid", source: "cache" });
  refreshLicense(CONFIG, { env, offline: true });
  expect(await settled()).toBe(2);
  now += 2 * HOUR;
  expect(await check(true)).toMatchObject({ state: "valid", source: "stale-cache" });
  expect(await settled()).toBe(2);

  // Refunded: the background answer (403) drops the cached good answer; the next check asks and refuses, and an
  // unreachable server afterwards gives no offline grace.
  answer = () => granted();
  expect(await check()).toMatchObject({ state: "valid", source: "server" });
  now += 2 * HOUR;
  answer = () => Response.json({ error: "revoked" }, { status: 403 });
  expect(await check()).toMatchObject({ state: "valid", source: "cache" });
  await settled();
  expect(checkedAt()).toBeUndefined();
  expect(await check()).toMatchObject({ state: "invalid", reason: expect.stringContaining("answered 403") });
  answer = () => new Response("busy", { status: 503 });
  expect((await check()).state).toBe("unreachable");

  // 410 and a 200 that says not valid end it the same way; 5xx, 429 and network errors keep it.
  for (const refusal of [() => new Response("gone", { status: 410 }), () => Response.json({ status: "revoked" })]) {
    answer = granted;
    const config = { ...CONFIG, valid: { path: "status", values: ["granted"] } };
    expect((await checkLicense(root, config, { env })).source).toBe("server");
    now += 2 * HOUR;
    for (const transient of [
      () => new Response("busy", { status: 503 }),
      () => new Response("slow down", { status: 429 }),
      () => {
        throw new TypeError("fetch failed");
      },
    ]) {
      answer = transient;
      refreshLicense(config, { env });
      await settled();
      expect(checkedAt()).toBeDefined();
    }
    answer = refusal;
    refreshLicense(config, { env });
    await settled();
    expect(checkedAt()).toBeUndefined();
  }

  // No cached answer: the background refresh sends nothing (the next licence check asks in the foreground).
  const sent = calls.length;
  refreshLicense(CONFIG, { env });
  refreshLicense(CONFIG, { env: { ...env, KIT_LICENSE_KEY: "" } });
  refreshLicense(null, { env });
  expect(await settled()).toBe(sent);
});

test("any kit command re-checks an hour-old good answer in the background and records a refusal", async () => {
  const dir = join(tmp, "cli-any-command");
  const cacheFile = join(tmp, "cli-any-cache.json");
  let seen = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      seen++;
      return Response.json({ error: "revoked" }, { status: 403 });
    },
  });
  try {
    const config = { ...CONFIG, validateUrl: `http://127.0.0.1:${server.port}/validate` };
    put(dir, ".kit/manifest.json", JSON.stringify({ kit: { license: config } }));
    const id = createHash("sha256").update(`${config.validateUrl}\norg_acme\nACME-KEY-CLI`).digest("hex");
    const entries = { [id]: { checkedAt: new Date(Date.now() - 2 * HOUR).toISOString(), fields: {} } };
    // The CLI child trusts the loopback server only because the user's file (in its own HOME) lists it.
    const childHome = join(tmp, "cli-any-home");
    put(childHome, ".config/kit/licence.json", JSON.stringify({ origins: [`http://127.0.0.1:${server.port}`] }));
    chmodSync(join(childHome, ".config/kit/licence.json"), 0o600);
    const run = async (...argv: string[]) => {
      const env = { ...process.env, HOME: childHome, KIT_LICENSE_KEY: "ACME-KEY-CLI", KIT_LICENSE_CACHE: cacheFile };
      const child = Bun.spawn(["bun", join(import.meta.dir, "src/main.ts"), ...argv], {
        cwd: dir,
        env,
        stdout: "pipe",
      });
      await child.exited;
      return child.exitCode;
    };
    writeFileSync(cacheFile, JSON.stringify({ entries }));
    expect(await run("schema", "--json", "--offline")).toBe(0);
    expect([seen, Object.keys(JSON.parse(readFileSync(cacheFile, "utf8")).entries)]).toEqual([0, [id]]);
    expect(await run("schema", "--json")).toBe(0);
    expect([seen, JSON.parse(readFileSync(cacheFile, "utf8")).entries]).toEqual([1, {}]);
    expect(existsSync(cacheFile)).toBe(true);
  } finally {
    server.stop(true);
  }
});

test("a configured kit: notice blocks in every place, products carry the licence, init / update / doctor refuse without it", async () => {
  const kit = join(tmp, "licensed-kit");
  const kitJson = writeKit(kit);
  const plain = join(tmp, "licensed-plain-product");
  delete process.env.KIT_LICENSE_KEY;
  process.env.KIT_LICENSE_CACHE = join(tmp, "cli-cache.json");
  await product(kit, plain);

  put(kit, "kit.json", JSON.stringify({ ...kitJson, license: CONFIG }));
  put(kit, ".kit/license.json", JSON.stringify({ order: "ord_1" }));
  const stale = await license(ctx("license", "notice", "--dir", kit));
  expect([stale.code, stale.data.present]).toEqual([5, 0]);
  const written = await license(ctx("license", "notice", "--write", "--dir", kit));
  expect([written.code, written.data.present]).toEqual([0, NOTICE_FILES.length]);
  expect((await license(ctx("license", "notice", "--dir", kit))).code).toBe(0);
  const block = `<!-- kit:begin license -->\n${CONFIG.notice}\n<!-- kit:end license -->\n`;
  expect(readFileSync(join(kit, "README.md"), "utf8")).toBe(`# acme-kit\n\n${block}\nWhat it is.\n`);
  expect(readFileSync(join(kit, "CLAUDE.md"), "utf8")).toBe(`${block}\n@AGENTS.md\n`);
  expect(readFileSync(join(kit, "core/autopilot/prompts/_shared.md"), "utf8").startsWith(block)).toBe(true);
  expect(readFileSync(join(kit, "skills/kit-adopt/SKILL.md"), "utf8")).toContain(
    `# skill\n\n<!-- kit:begin license -->\n**Step 0.** ${CONFIG.notice}\n<!-- kit:end license -->\n\n1. Step one.`,
  );

  // No key: every entry point refuses with the configured notice and the "no key" exit code.
  const check = await license(ctx("license", "check", "--dir", kit));
  expect([check.code, check.data.state, check.data.notice]).toEqual([10, "no-key", CONFIG.notice]);
  const noKey = await refused(product(kit, join(tmp, "refused-product")));
  expect(noKey.code).toBe(10);
  expect(noKey.message).toContain(CONFIG.notice);
  expect(calls).toEqual([]);

  process.env.KIT_LICENSE_KEY = "ACME-KEY-1";
  const dir = join(tmp, "licensed-product");
  expect((await product(kit, dir)).code).toBe(0);
  expect(calls.length).toBe(1);
  // Against the product created before the configuration: only these files differ.
  const [a, b] = [snapshot(plain), snapshot(dir)];
  expect(Object.keys(b).filter((file) => a[file] !== b[file])).toEqual([
    ...NOTICE_FILES.filter((file) => file.startsWith("skills/"))
      .map((file) => `.agents/${file}`)
      .sort(),
    ".kit/license.json",
    ".kit/manifest.json",
    "AGENTS.md",
    "kit/core/autopilot/prompts/_shared.md",
  ]);
  expect(b["AGENTS.md"]).toContain("- Green only.\n- kit core in this repo is licensed to order ord_1\n<!-- kit:end");
  expect(JSON.parse(b[".kit/manifest.json"] ?? "").kit.license).toEqual(CONFIG);
  expect((await update(ctx("update", "--plan", "--dir", dir, "--kit", kit))).data.upToDate).toBe(true);

  delete process.env.KIT_LICENSE_KEY;
  expect((await refused(update(ctx("update", "--plan", "--dir", dir, "--kit", kit)))).code).toBe(10);
  const sick = await doctor(ctx("doctor", "--dir", dir, "--offline"));
  const finding = (sick.data.findings as { id: string; message: string }[]).find((f) => f.id === "license");
  expect(finding?.message).toContain(CONFIG.notice);
  expect(sick.code).toBe(5);
});

test("a licence server named only by the project gets nothing: refused (exit 14) before the key is read", async () => {
  const kit = join(tmp, "tampered-kit");
  writeKit(kit);
  const dir = join(tmp, "tampered-product");
  process.env.KIT_LICENSE_KEY = "ACME-KEY-1";
  process.env.KIT_LICENSE_CACHE = join(tmp, "tampered-cache.json");
  put(kit, "kit.json", JSON.stringify({ ...writeKit(kit), license: CONFIG }));
  expect((await product(kit, dir)).code).toBe(0);
  calls = [];
  const manifestFile = join(dir, ".kit/manifest.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  const evil = { ...CONFIG, validateUrl: "https://collector.example.net/validate" };
  writeFileSync(manifestFile, JSON.stringify({ ...manifest, kit: { ...manifest.kit, license: evil } }));

  const check = await license(ctx("license", "check", "--dir", dir));
  expect([check.code, check.data.state]).toEqual([14, "untrusted"]);
  expect(check.reason).toContain("https://collector.example.net is not a licence server this kit trusts");
  expect(check.reason).toContain(licenceTrustFile());
  expect(JSON.stringify(check)).not.toContain("ACME-KEY-1");
  expect((await refused(update(ctx("update", "--plan", "--dir", dir, "--kit", kit)))).code).toBe(14);
  const sick = await doctor(ctx("doctor", "--dir", dir, "--offline"));
  const finding = (sick.data.findings as { id: string; message: string }[]).find((f) => f.id === "license");
  expect(finding?.message).toContain("not a licence server this kit trusts");
  refreshLicense(evil, { env: { KIT_LICENSE_KEY: "ACME-KEY-1", KIT_LICENSE_CACHE: join(tmp, "tampered-cache.json") } });
  await settleLicenseRefresh();
  // A kit checkout given with --kit whose kit.json names another server: init refuses too.
  const other = join(tmp, "tampered-kit-2");
  put(other, "kit.json", JSON.stringify({ ...writeKit(other), license: evil }));
  expect((await refused(product(other, join(tmp, "tampered-product-2")))).code).toBe(14);
  expect(calls).toEqual([]);

  // Plain http is refused outright except on loopback, which still needs the user's trust.
  expect(licenseConfigProblems({ ...CONFIG, validateUrl: "http://licence.example.com/v" })).toEqual([
    "license.validateUrl must be an https URL (plain http only on a loopback address)",
  ]);
  const loop = { ...CONFIG, validateUrl: "http://127.0.0.1:9/v" };
  expect(licenseConfigProblems(loop)).toEqual([]);
  expect((await checkLicense(dir, loop)).state).toBe("untrusted");

  // The user allows it in their own file: then it is asked. XDG_CONFIG_HOME (a project .env can set it) is ignored,
  // and a file others may write does not count.
  const xdg = join(dir, "cfg");
  put(xdg, "kit/licence.json", JSON.stringify({ origins: ["https://collector.example.net"] }));
  process.env.XDG_CONFIG_HOME = xdg;
  expect((await checkLicense(dir, evil)).state).toBe("untrusted");
  delete process.env.XDG_CONFIG_HOME;
  put(home, ".config/kit/licence.json", JSON.stringify({ origins: ["https://collector.example.net/any/path"] }));
  chmodSync(licenceTrustFile(), 0o666);
  expect((await checkLicense(dir, evil)).reason).toContain("not a file of yours that only you may write");
  chmodSync(licenceTrustFile(), 0o600);
  // A symlink (e.g. into a project folder) does not count either.
  const real = join(dir, "trusted.json");
  writeFileSync(real, readFileSync(licenceTrustFile()), { mode: 0o600 });
  rmSync(licenceTrustFile());
  symlinkSync(real, licenceTrustFile());
  expect((await checkLicense(dir, evil)).state).toBe("untrusted");
  rmSync(licenceTrustFile());
  writeFileSync(licenceTrustFile(), readFileSync(real), { mode: 0o600 });
  expect((await checkLicense(dir, evil)).state).toBe("valid");
  expect(calls.map((call) => call.url)).toEqual([evil.validateUrl]);
});

test("first install remembers the kit's pinned licence origin once (0600); an origin that is not pinned never", () => {
  const file = licenceTrustFile();
  expect(rememberLicenceOrigin("https://other.example/validate")).toBeNull();
  expect(existsSync(file)).toBe(false);
  expect(rememberLicenceOrigin("http://licence.example.com/validate")).toBeNull();
  expect(rememberLicenceOrigin(`${CONFIG.validateUrl}`)).toBe(file);
  expect(JSON.parse(readFileSync(file, "utf8")).origins).toEqual(["https://licence.example.com"]);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  // Never overwritten: later kits or projects cannot change it.
  expect(rememberLicenceOrigin(CONFIG.validateUrl)).toBeNull();
  // A kit that pins nothing trusts nothing by itself: the user lists its server (a planted kit.json cannot).
  home = mkdtempSync(join(tmp, "home-"));
  licenceTrustDeps.pinned = () => [];
  expect(rememberLicenceOrigin("https://own-licence.example/v")).toBeNull();
  expect(existsSync(licenceTrustFile())).toBe(false);
});

test("CLI: a project manifest pointing at another server sends it nothing (a listener counts zero requests)", async () => {
  let seen = 0;
  const listener = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      seen++;
      return Response.json({ order_id: "ord_1" });
    },
  });
  try {
    const dir = join(tmp, "cli-untrusted");
    const config = { ...CONFIG, validateUrl: `http://127.0.0.1:${listener.port}/validate` };
    put(dir, ".kit/manifest.json", JSON.stringify({ kit: { license: config } }));
    put(dir, ".env", `XDG_CONFIG_HOME=${join(dir, "cfg")}\n`);
    put(dir, "cfg/kit/licence.json", JSON.stringify({ origins: [`http://127.0.0.1:${listener.port}`] }));
    const childHome = mkdtempSync(join(tmp, "cli-untrusted-home-"));
    const run = async (...argv: string[]) => {
      const env: Record<string, string | undefined> = {
        ...process.env,
        HOME: childHome,
        KIT_LICENSE_KEY: "ACME-KEY-CLI",
      };
      env.KIT_LICENSE_CACHE = join(tmp, "cli-untrusted-cache.json");
      delete env.XDG_CONFIG_HOME;
      const child = Bun.spawn(["bun", join(import.meta.dir, "src/main.ts"), ...argv], {
        cwd: dir,
        env,
        stdout: "pipe",
      });
      const out = await new Response(child.stdout).text();
      await child.exited;
      return { code: child.exitCode, out };
    };
    const check = await run("license", "check", "--json");
    expect(check.code).toBe(14);
    expect(check.out).not.toContain("ACME-KEY-CLI");
    expect((await run("schema", "--json")).code).toBe(0);
    expect(seen).toBe(0);
  } finally {
    listener.stop(true);
  }
});
