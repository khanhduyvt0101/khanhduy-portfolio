#!/usr/bin/env bun
/**
 * Derived patched base image (README "Patched base images"): upstream image by digest + only the named distro packages
 * upgraded, built locally and tagged by its image ID:
 *   bun kit/core/rollout/patch-image-cli.ts --base <repo>[:<tag>]@sha256:<digest> --name <local repo>
 *     --package <pkg[=version]> [--package ...] [--docker <executable>]
 * Prints the Dockerfile, each package's old -> new version and, last, the ref to pin (`<name>:<tag>-<id12>`).
 * Exit codes: 0 built, 1 usage or tool failure, 3 a package did not change (no fix in the distro mirror yet).
 */
import { spawnSync } from "node:child_process";
import { assertPin } from "../gates/src/pin.ts";
import { patchImage } from "./src/patch-image.ts";

// a pinned dispatch (KIT_PIN) runs only as that Kit revision (exit 78 otherwise)
assertPin(import.meta.dir);
const argv = process.argv.slice(2);
const values = (name: string) =>
  argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] ? [argv[i + 1] as string] : []));
const base = values("base")[0];
const name = values("name")[0];
const packages = values("package");
if (!base || !name || !packages.length) {
  console.error(
    "usage: bun kit/core/rollout/patch-image-cli.ts --base <repo>[:<tag>]@sha256:<digest> --name <local repo> --package <pkg[=version]> [--package ...] [--docker <exe>]",
  );
  process.exit(1);
}
const run = (cmd: string[], input?: string) => {
  const [program = "docker", ...args] = cmd;
  const r = spawnSync(program, args, { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ?? "") };
};
try {
  const docker = values("docker")[0];
  const r = patchImage({ base, name, packages, run, log: (l) => console.log(l), ...(docker ? { docker } : {}) });
  if (r.outcome === "unchanged") {
    console.error(`patch-image: not upgraded (no fix in the mirror yet?): ${r.unchanged.join(" ")}; nothing tagged`);
    process.exit(3);
  }
  console.log(`patch-image: built ${r.id}`);
  console.log(r.ref);
} catch (e) {
  console.error(`patch-image: ${(e as Error).message}`);
  process.exit(1);
}
