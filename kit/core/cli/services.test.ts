// `kit services`: the chooser over the service installers. A fixture kit declares three services; the installer
// scripts are never started (an injected runner answers with the exit codes of docs/standards/service-installers.md).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "./src/args.ts";
import { services } from "./src/commands/services.ts";
import type { Ctx } from "./src/ctx.ts";

const kit = mkdtempSync(join(tmpdir(), "kit-services-"));
afterAll(() => rmSync(kit, { recursive: true, force: true }));
const os = [process.platform];
writeFileSync(
  join(kit, "kit.json"),
  JSON.stringify({
    name: "acme-kit",
    version: "1.0.0",
    installable: {
      "notes-server": {
        from: "services/notes",
        to: "kit/services/notes",
        services: [
          {
            name: "notes",
            summary: "Keeps the notes",
            installer: "deploy/install.sh",
            needs: { ramMb: 256, ports: [4100], accounts: [], os },
          },
        ],
      },
      "mail-server": {
        from: "services/mail",
        to: "kit/services/mail",
        services: [
          {
            name: "mail",
            summary: "Sends the mail",
            installer: "deploy/install.sh",
            needs: { accounts: ["a mail account"], os: ["any"] },
          },
          { name: "tiers", summary: "Host tiers", installer: "install.sh", verbs: ["install", "check"], needs: { os } },
        ],
      },
      "absent-server": {
        from: "services/absent",
        to: "kit/services/absent",
        services: [{ name: "absent", summary: "Not in this checkout", installer: "deploy/install.sh", needs: { os } }],
      },
    },
  }),
);
for (const file of [
  "services/notes/deploy/install.sh",
  "services/mail/deploy/install.sh",
  "services/mail/install.sh",
]) {
  mkdirSync(join(kit, file, ".."), { recursive: true });
  writeFileSync(join(kit, file), "#!/bin/sh\nexit 99\n"); // never run: the runner below stands in
}

function kitServices(argv: string[], codes: Record<string, number> = {}) {
  const calls: string[] = [];
  const args = parseArgs(["services", "--dir", kit, ...argv]);
  const ctx: Ctx = {
    args,
    json: true,
    yes: argv.includes("--yes"),
    dryRun: argv.includes("--dry-run"),
    offline: true,
    print: () => {},
  };
  const result = services(ctx, (cmd) => {
    const call = cmd.map((part) => part.replace(`${kit}/`, "")).join(" ");
    calls.push(call);
    return { code: codes[call] ?? 0, out: `output of ${call}` };
  });
  return result.then((r) => ({ ...r, calls }));
}

test("list: every declared service with what it does, what it needs, installed and healthy from --check", async () => {
  const r = await kitServices(["list"], {
    "services/notes/deploy/install.sh --check": 3,
    "services/mail/install.sh --check": 1,
  });
  const rows = (r.data.services as Record<string, unknown>[]).map((s) => [s.name, s.installed, s.healthy]);
  expect(rows).toEqual([
    ["notes", false, null],
    ["mail", true, true],
    ["tiers", true, false],
    ["absent", null, null],
  ]);
  expect(r.data.services).toContainEqual(
    expect.objectContaining({
      name: "notes",
      summary: "Keeps the notes",
      module: "notes-server",
      needs: { ramMb: 256, ports: [4100], accounts: [], os },
    }),
  );
  expect(r.human).toContain(
    "notes           not installed          Keeps the notes\n                needs: 256 MB RAM; port 4100",
  );
  expect(r.human).toContain("accounts: a mail account");
  expect(r.calls.every((c) => c.endsWith(" --check"))).toBe(true); // a list never installs
});

test("install, check and uninstall run that one service's installer and nothing else", async () => {
  const install = await kitServices(["install", "notes"]);
  expect([install.status, install.calls]).toEqual(["ok", ["services/notes/deploy/install.sh install"]]);
  const extra = await kitServices(["install", "tiers", "--", "--config", "host.json"]);
  expect(extra.calls).toEqual(["services/mail/install.sh install --config host.json"]);
  const absent = await kitServices(["check", "notes"], { "services/notes/deploy/install.sh --check": 3 });
  expect([absent.status, absent.code, absent.data.installed, absent.next]).toEqual([
    "action_required",
    0,
    false,
    ["kit services install notes"],
  ]);
  const drift = await kitServices(["check", "notes"], { "services/notes/deploy/install.sh --check": 1 });
  expect([drift.status, drift.code, drift.data.output]).toEqual([
    "error",
    5,
    "output of services/notes/deploy/install.sh --check",
  ]);
  // uninstall is confirmed, and --purge is passed on only when asked
  const unconfirmed = await kitServices(["uninstall", "notes"]);
  expect([unconfirmed.code, unconfirmed.calls]).toEqual([4, []]);
  expect((await kitServices(["uninstall", "notes", "--yes"])).calls).toEqual([
    "services/notes/deploy/install.sh uninstall",
  ]);
  expect((await kitServices(["uninstall", "notes", "--yes", "--purge"])).calls).toEqual([
    "services/notes/deploy/install.sh uninstall --purge",
  ]);
  expect((await kitServices(["install", "notes", "--dry-run"])).calls).toEqual([]);
});

test("refusals: an unknown name, a verb the installer lacks, a module that is not in the repo", async () => {
  await expect(kitServices(["install", "nope"])).rejects.toThrow(
    /unknown service "nope" \(known: notes, mail, tiers, absent\)/,
  );
  await expect(kitServices(["uninstall", "tiers", "--yes"])).rejects.toThrow(/tiers has no uninstall/);
  await expect(kitServices(["install"])).rejects.toThrow(/usage: kit services/);
  const missing = await kitServices(["install", "absent"]);
  expect([missing.status, missing.next, missing.calls]).toEqual([
    "action_required",
    ["kit add modules absent-server"],
    [],
  ]);
});
