// `kit doctor --support`: enough to reproduce a report, and nothing that identifies the machine or leaks a value.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "./src/args.ts";
import { doctor } from "./src/commands/doctor.ts";
import { scrub, supportReport } from "./src/commands/doctor-support.ts";
import { fail } from "./src/result.ts";

const tmp = mkdtempSync(join(tmpdir(), "kit-support-"));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  delete process.env.ACME_API_TOKEN;
});

test("doctor --support: OS, Bun, kit identity, packs and findings; no env value, URL, host, home or outside path", async () => {
  const root = join(tmp, "repo");
  mkdirSync(join(root, ".kit"), { recursive: true });
  const kit = { version: "1.2.0", upstream: "https://git.example.com/acme/acme-kit.git", tagPrefix: "acme-kit@" };
  const manifest = {
    schema: 1,
    kind: "product",
    kit: { ...kit, commit: "0123456789abcdef0123456789abcdef01234567" },
    product: { id: "acme-app", name: "Acme App", domain: "app.example.com" },
    modules: {},
    platforms: { web: { version: "1.0.0", paths: {} } },
    changes: { applied: [], skipped: {} },
  };
  writeFileSync(join(root, ".kit", "manifest.json"), JSON.stringify(manifest));
  process.env.ACME_API_TOKEN = "tok_live_0123456789";

  const printed: string[] = [];
  const result = await doctor({
    args: parseArgs(["doctor", "--support", "--dir", root, "--offline"]),
    json: false,
    yes: false,
    dryRun: false,
    offline: true,
    print: (line) => printed.push(line),
  });
  expect(result.code).toBe(0); // a report, not a verdict
  expect(printed).toEqual([]);
  const text = result.human ?? "";
  expect(text).toContain("kit: acme-kit 1.2.0 (commit 0123456789ab)");
  expect(text).toContain(`os: ${process.platform} `);
  expect(text).toContain(`bun: ${Bun.version}`);
  expect(text).toContain("platform packs: web 1.0.0");
  expect(text).toMatch(/findings: \d+ errors, \d+ warnings\n/);
  expect(text).toContain("\n  ERROR agents-missing AGENTS.md: file is missing");
  expect(result.data.support).toMatchObject({
    kit: { name: "acme-kit", version: "1.2.0" },
    platforms: { web: "1.0.0" },
  });
  for (const hidden of [tmp, "git.example.com", "app.example.com", "Acme App", "tok_live_0123456789"])
    expect(JSON.stringify(result.data) + text).not.toContain(hidden);

  // Whatever a finding carries is scrubbed: env values, URLs, the host, the home directory, paths outside the repo.
  const dirty = `key tok_live_0123456789 at https://user:pw@git.example.com/x on ${hostname()}, read ${homedir()}/.config/acme/key and /etc/acme/secrets.env, kept ${root}/packages/app/src/a.ts`;
  const clean = scrub(dirty, root);
  expect(clean).toBe(
    "key <env> at <url> on <host>, read <home>/.config/acme/key and <path>, kept packages/app/src/a.ts",
  );
  for (const hidden of ["tok_live", "git.example.com", "/etc/acme", homedir()]) expect(clean).not.toContain(hidden);
  const report = supportReport(root, fail("x", 5, { findings: [{ id: "probe", severity: "error", message: dirty }] }));
  expect(report.human).toContain("ERROR probe: key <env> at <url>");
  expect(report.human).not.toContain("tok_live");
});
