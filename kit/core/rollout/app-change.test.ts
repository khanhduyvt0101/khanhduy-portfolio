import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appChange } from "./src/index.ts";

// A nightly Kit sync moves .kit/pin (and kit/, .kit/manifest.json). A client app's release plan that counted it as an
// app change left the app pending without release notes, and the next release of any part (a website-only bugfix)
// stopped at the notes preflight. The Kit-only move now defers the app to its next own change.
const MATCH = String.raw`^(packages/(macos|engine)/|bun\.lock$|\.kit/pin$)`;
const EXCEPT = String.raw`^packages/macos/scripts/`;
const CLI = join(import.meta.dir, "app-change-cli.ts");

test("appChange: Kit sync paths alone defer the app; its own input releases it", () => {
  expect(appChange([".kit/pin", ".kit/manifest.json", "kit/core/watch/x.ts"], new RegExp(MATCH)).state).toBe(
    "kit-only",
  );
  expect(appChange([".kit/pin", "packages/engine/a.ts"], new RegExp(MATCH))).toEqual({
    state: "app",
    app: ["packages/engine/a.ts"],
    kit: [".kit/pin"],
  });
  expect(appChange(["packages/macos/scripts/release.sh"], new RegExp(MATCH), new RegExp(EXCEPT)).state).toBe("none");
  expect(appChange(["packages/website/index.ts"], new RegExp(MATCH)).state).toBe("none");
  expect(appChange(null, new RegExp(MATCH)).state).toBe("unknown");
});

test("app-change-cli: exit 10 on a pin-only move, 0 on an app change, 11 on nothing, 0 on an unknown base", () => {
  const cwd = mkdtempSync(join(tmpdir(), "kit-app-change-"));
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const put = (file: string, text: string) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  const cli = (from: string) =>
    spawnSync("bun", [CLI, "--from", from, "--match", MATCH, "--except", EXCEPT, "--cwd", cwd], {
      cwd,
      encoding: "utf8",
    });
  try {
    git("init", "-q", "-b", "main");
    git("config", "user.email", "a@example.com");
    git("config", "user.name", "a");
    put("packages/engine/a.ts", "export {}\n");
    mkdirSync(join(cwd, ".kit"));
    symlinkSync("/opt/kit/releases/aaaa", join(cwd, ".kit/pin"));
    git("add", "-A");
    git("commit", "-qm", "app");
    const live = git("rev-parse", "HEAD");

    unlinkSync(join(cwd, ".kit/pin"));
    symlinkSync("/opt/kit/releases/bbbb", join(cwd, ".kit/pin"));
    put(".kit/manifest.json", "{}\n");
    put("packages/macos/scripts/release.sh", "# pipeline\n");
    git("add", "-A");
    git("commit", "-qm", "kit sync + release script");
    const pinOnly = cli(live);
    expect(pinOnly.status).toBe(10);
    expect(pinOnly.stdout).toContain("kit-only");
    expect(pinOnly.stdout).toContain(".kit/pin");

    expect(cli(git("rev-parse", "HEAD")).status).toBe(11);

    put("packages/engine/a.ts", "export const fixed = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "engine fix");
    const own = cli(live);
    expect(own.status).toBe(0);
    expect(own.stdout).toContain("app: 1 own input(s)");

    const unknown = cli("0123456789abcdef0123456789abcdef01234567");
    expect(unknown.status).toBe(0);
    expect(unknown.stdout).toContain("unknown");
    expect(spawnSync("bun", [CLI, "--from", live], { cwd }).status).toBe(2);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
