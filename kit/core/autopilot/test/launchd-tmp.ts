import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { privacyProtected } from "../schedulers/os-timers.ts";

/**
 * A temp base a launchd job could read, as a real install's state and log dirs must be: a build job on a Mac gets
 * TMPDIR on another volume (/Volumes/...), which os-timers refuses for launchd on purpose (TCC). Elsewhere: TMPDIR.
 */
export function launchdSafeTmp(): string {
  return privacyProtected(tmpdir(), homedir()) ? realpathSync("/tmp") : tmpdir();
}
