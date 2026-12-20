import { join } from "node:path";
import { tryReadJson, writeJson } from "./fsx.ts";
import { packCopyPath } from "./install.ts";
import type { Manifest } from "./manifest.ts";
import type { PlannedChange } from "./plan.ts";

type EnvEntry = { name: string } & Record<string, unknown>;

/**
 * Env declarations of a pack copy held back for human-class notes: `names` keep the repo's own entries (or stay
 * absent) until every note in `notes` is closed with `--done`; `theirs` is what the target kit declares for them.
 */
export interface EnvHold {
  notes: string[];
  names: string[];
  theirs: EnvEntry[];
}

type PackCopy = { wire?: { env?: EnvEntry[] } & Record<string, unknown>; envHeld?: EnvHold } & Record<string, unknown>;

const same = (a?: EnvEntry, b?: EnvEntry) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Human-class notes of the plan that name this pack and touch env or secrets: they hold its env declarations. */
export function holdingNotes(changes: PlannedChange[], platform: string): string[] {
  return changes
    .filter((c) => c.action === "human" && (c.touches.env || c.touches.secrets) && c.platforms.includes(platform))
    .map((c) => c.id);
}

/**
 * The pack copy to write for `target`: env declarations the holding notes change keep the repo's current entries
 * until those notes are closed with `--done` (a `--skip` keeps them: the repo opted out); everything else follows the
 * target kit. Null when nothing is held: the copy is the target's file as it is.
 */
export function packCopy(
  target: PackCopy,
  current: PackCopy | null,
  holding: string[],
  applied: readonly string[],
): PackCopy | null {
  const targetEnv = target.wire?.env ?? [];
  const currentEnv = current?.wire?.env ?? [];
  const prior = current?.envHeld;
  const priorOpen = (prior?.notes ?? []).filter((id) => !applied.includes(id));
  const names = new Set(priorOpen.length ? (prior?.names ?? []) : []);
  if (holding.length && current) {
    const byName = (env: EnvEntry[], name: string) => env.find((e) => e.name === name);
    for (const name of new Set([...targetEnv, ...currentEnv].map((e) => e.name)))
      if (!same(byName(currentEnv, name), byName(targetEnv, name))) names.add(name);
  }
  const notes = [...new Set([...priorOpen, ...holding])];
  if (!notes.length || !names.size) return null;
  const env = [
    ...targetEnv.flatMap((e) => (names.has(e.name) ? currentEnv.filter((c) => c.name === e.name) : [e])),
    ...currentEnv.filter((c) => names.has(c.name) && !targetEnv.some((e) => e.name === c.name)),
  ];
  const theirs = targetEnv.filter((e) => names.has(e.name));
  return { ...target, wire: { ...(target.wire ?? {}), env }, envHeld: { notes, names: [...names].sort(), theirs } };
}

/** Held env declarations per pack of the repo, for the command output. */
export function heldEnv(root: string, manifest: Manifest): Record<string, { notes: string[]; names: string[] }> {
  const out: Record<string, { notes: string[]; names: string[] }> = {};
  for (const id of Object.keys(manifest.platforms)) {
    const held = tryReadJson<PackCopy>(join(root, packCopyPath(id)))?.envHeld;
    if (held) out[id] = { notes: held.notes, names: held.names };
  }
  return out;
}

/**
 * `--done <id>`: when the last open note holding a pack's env declarations is closed, the copy takes what the
 * target kit declared for them. Returns the packs written.
 */
export function releaseHeldEnv(root: string, manifest: Manifest, id: string, write: boolean): string[] {
  const released: string[] = [];
  for (const platform of Object.keys(manifest.platforms)) {
    const file = join(root, packCopyPath(platform));
    const copy = tryReadJson<PackCopy>(file);
    const held = copy?.envHeld;
    if (!copy || !held?.notes.includes(id)) continue;
    const open = held.notes.filter((n) => n !== id && !manifest.changes.applied.includes(n));
    if (open.length) {
      copy.envHeld = { ...held, notes: open };
    } else {
      const names = new Set(held.names);
      const env = [...(copy.wire?.env ?? []).filter((e) => !names.has(e.name)), ...held.theirs];
      copy.wire = { ...(copy.wire ?? {}), env };
      delete copy.envHeld;
      released.push(platform);
    }
    if (write) writeJson(file, copy);
  }
  return released;
}
