/**
 * `kit channel <adapter> [args...]`: runs the store channel adapter `packs/channels/<adapter>/adapter.ts` of THIS Kit
 * revision with the caller's argv, cwd, environment and stdio (adapters print their own JSON and exit codes). A thin
 * product (kit.vendor sdk) runs it through its pinned CLI (`bun kit/core/cli/src/main.ts channel app-store publish ...`);
 * its copy keeps the channel library files, real adapters it names or imports, and runnable stubs for the rest.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/** The channels dir beside this CLI: `<kit>/packs/channels` (a Kit tree, host/cli/src) or `<repo>/kit/packs/channels`. */
export function channelsDir(here: string = import.meta.dir): string {
  return join(resolve(here, "../../.."), "packs", "channels");
}

export function runChannel(argv: string[], here: string = import.meta.dir): never {
  const [id, ...args] = argv;
  if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    console.error("usage: kit channel <adapter> [adapter args...] (adapters: packs/channels/<adapter>/adapter.ts)");
    process.exit(2);
  }
  const file = join(channelsDir(here), id, "adapter.ts");
  if (!existsSync(file)) {
    console.error(`kit channel: no adapter "${id}" in ${channelsDir(here)}`);
    process.exit(2);
  }
  const r = spawnSync(process.execPath, [file, ...args], { stdio: "inherit", cwd: process.cwd(), env: process.env });
  if (r.error) {
    console.error(`kit channel: cannot start ${file}: ${r.error.message}`);
    process.exit(127);
  }
  if (r.signal) process.kill(process.pid, r.signal);
  process.exit(r.status ?? 1);
}
