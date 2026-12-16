#!/usr/bin/env bun
// Runs INSIDE a contained run's rebase phase (`sandbox/contained.ts`), as the box's uid, in a fresh copy of the run's
// branch that already knows the new base as `refs/remotes/origin/<base>`: the runner's own rebase (`git.ts`
// onNewestBase, copied into the box from the runner, never the tree's), then one line `KIT_REBASE: <outcome>`. The
// commits leave the box as its bundle; the runner checks them against the new base itself.
//   bun rebase.ts <base branch>

import { onNewestBase } from "../git.ts";
import type { Settings } from "../types.ts";
import { realExec } from "../util.ts";

const base = process.argv[2] ?? "main";
const outcome = await onNewestBase(
  { baseBranch: base } as Settings,
  realExec,
  process.cwd(),
  `refs/remotes/origin/${base}`,
);
console.log(`KIT_REBASE: ${outcome}`);
