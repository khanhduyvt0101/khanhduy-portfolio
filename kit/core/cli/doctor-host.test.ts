import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathFindings } from "./src/commands/doctor-host.ts";

test("doctor: a PATH link into a git checkout is a warning; a link into a release dir is not", () => {
  const root = mkdtempSync(join(tmpdir(), "kit-path-"));
  try {
    mkdirSync(join(root, "work", "acme", ".git"), { recursive: true });
    mkdirSync(join(root, "work", "acme", "bin"));
    writeFileSync(join(root, "work", "acme", "bin", "acme-ops"), "#!/bin/sh\n");
    mkdirSync(join(root, "opt", "acme", "current", "bin"), { recursive: true });
    writeFileSync(join(root, "opt", "acme", "current", "bin", "acme"), "#!/bin/sh\n");
    mkdirSync(join(root, "bin"));
    symlinkSync(join(root, "work", "acme", "bin", "acme-ops"), join(root, "bin", "acme-ops"));
    symlinkSync(join(root, "opt", "acme", "current", "bin", "acme"), join(root, "bin", "acme"));
    // the scratch dir may itself sit in a git checkout: stop the walk at `root`, as GIT_CEILING_DIRECTORIES does
    const found = pathFindings(`${join(root, "bin")}:/nonexistent`, "linux", root);
    expect(found.map((f) => [f.id, f.path])).toEqual([["path-into-checkout", join(root, "bin", "acme-ops")]]);
    expect(pathFindings(join(root, "bin"), "win32")).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
