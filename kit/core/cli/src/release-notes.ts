import { existsSync } from "node:fs";
import { join } from "node:path";
import legacySchema from "../schemas/changes.schema.json" with { type: "json" };
import noteSchema from "../schemas/release-note.schema.json" with { type: "json" };
import { readJson, subdirs, walk } from "./fsx.ts";
import { KitError } from "./result.ts";
import { type Schema, validate } from "./validate.ts";

export interface Change {
  id: string;
  title: string;
  class: "core" | "scaffold" | "platform" | "agents";
  modules: string[];
  platforms: string[];
  intent: string;
  why: string;
  verify: string[];
  risk: string;
  touches: { db: boolean; env: boolean; secrets: boolean };
  optIn: boolean;
  /** Who the note is for; absent = `both`. */
  audience?: "fleet" | "edition" | "both";
  /** True: an installed repo must act (`migration` says what) or it breaks. */
  breaking?: boolean;
  migration?: string;
}

/** Why a note is not acceptable beyond its schema, or null. */
export function noteRuleProblem(note: Change): string | null {
  if (note.breaking === true && !note.migration?.trim())
    return `note ${note.id} is breaking and needs a non-empty "migration" (what an installed repo must do)`;
  return null;
}

function readValidated<T>(root: string, path: string, schema: Schema): T {
  let value: unknown;
  try {
    value = readJson(join(root, path));
  } catch (error) {
    throw new KitError(`${path} cannot be read as JSON: ${(error as Error).message}`);
  }
  const errors = validate(value, schema);
  if (errors.length) throw new KitError(`${path} is invalid: ${errors[0]}`, 1, { errors });
  return value as T;
}

/** Flat notes directory of a kit checkout (lanes layout): `notes/<version>-<slug>.json`, the version in the id. */
export const NOTES_DIR = "notes";

/** The version a note id starts with (`0.2.0-foo` -> `0.2.0`), or null. */
export const noteVersion = (id: string): string | null => /^(\d+\.\d+\.\d+)-/.exec(id)?.[1] ?? null;

/** Versions that have notes: from the ids in flat `notes/` and the legacy `releases/<version>/` directories. */
export function noteVersions(root: string): string[] {
  const versions = new Set(subdirs(join(root, "releases")));
  for (const name of walk(join(root, NOTES_DIR), false)) {
    const version = name.endsWith(".json") ? noteVersion(name) : null;
    if (version) versions.add(version);
  }
  return [...versions];
}

/**
 * The notes of `version`: flat `notes/<version>-*.json` and the legacy layouts (`releases/<version>/changes.json`,
 * `releases/<version>/{notes,changes}/`), in stable ID order. Never silently pick one side of a duplicate.
 */
export function readReleaseNotes(root: string, version: string): Change[] {
  const release = `releases/${version}`;
  const notes = new Map<string, Change>();
  const add = (note: Change, path: string) => {
    if (!note.id.startsWith(`${version}-`)) throw new KitError(`${path}: note ${note.id} must start with ${version}-`);
    if (notes.has(note.id)) throw new KitError(`${path}: duplicate note id ${note.id}`);
    const problem = noteRuleProblem(note);
    if (problem) throw new KitError(`${path}: ${problem}`);
    notes.set(note.id, note);
  };
  const legacy = `${release}/changes.json`;
  if (existsSync(join(root, legacy))) {
    const data = readValidated<{ version: string; changes: Change[] }>(root, legacy, legacySchema as Schema);
    if (data.version !== version) throw new KitError(`${legacy}: version must match its directory (${version})`);
    for (const note of data.changes) add(note, legacy);
  }
  for (const dir of [`${release}/notes`, `${release}/changes`, NOTES_DIR]) {
    for (const name of walk(join(root, dir), false)) {
      if (!name.endsWith(".json") || (dir === NOTES_DIR && !name.startsWith(`${version}-`))) continue;
      const path = `${dir}/${name}`;
      const note = readValidated<Change>(root, path, noteSchema as Schema);
      if (name !== `${note.id}.json`) throw new KitError(`${path}: filename must be ${note.id}.json`);
      add(note, path);
    }
  }
  return [...notes.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
