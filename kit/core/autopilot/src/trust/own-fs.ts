// Runner files inside a worktree (`.autopilot/`: prompt, result, usage) are written and read as the runner, often
// root, in a tree the session or a merged change shaped. A link committed at `.autopilot` (or at one of its files)
// would make the runner write or read through it anywhere on the host (final review #7). These helpers never follow
// one: a link or file where the runner wants its folder is replaced, files are created fresh with O_NOFOLLOW, and
// reads refuse a link. Standard `security.md` rule 11. (The OS sandbox has its own copy: `sandbox/box.ts` ownDir.)

import {
  closeSync,
  constants as FS,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

/** `root/rel` as a real folder the runner made: a link or file in the way is removed (never followed). */
export function ownFolder(root: string, rel: string): string {
  let at = root;
  for (const part of rel.split("/").filter(Boolean)) {
    if (part === "..") throw new Error(`path ${rel} leaves ${root}`);
    at = join(at, part);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (st?.isDirectory()) continue;
    if (st) rmSync(at, { force: true });
    mkdirSync(at);
  }
  return at;
}

/** Write a new file (an old one, a link or a folder at the path is removed first; the open never follows a link). */
export function ownWrite(file: string, data: string): void {
  rmSync(file, { force: true, recursive: true });
  const fd = openSync(file, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o644);
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

/** A regular file's text, at most `max` bytes; null when missing, a link, not a regular file or bigger. */
export function ownRead(file: string, max = 4 * 1024 * 1024): string | null {
  let fd: number;
  try {
    fd = openSync(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, buf, got, st.size - got, got);
      if (n <= 0) break;
      got += n;
    }
    return buf.subarray(0, got).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
