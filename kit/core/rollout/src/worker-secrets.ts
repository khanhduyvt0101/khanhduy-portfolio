/**
 * Secrets of a Worker travel with the version a release uploads (`wrangler versions upload --secrets-file`): config and
 * key change together at the canary, and a rollback brings the old key back with the old config. Cloudflare never shows
 * a secret's value, so each version also carries a print (keyed hash, `KIT_SECRET_PRINTS`) of every value it was given;
 * the next release compares the live version's prints with the vault and names what changed. Values are never printed.
 *
 * A Worker's committed spec `worker-secrets.<worker>.json` next to its config turns this on (`committedSpec`); a live
 * secret no release compared yet is compared through a dev session (`./secret-session.ts`).
 *
 * Every vault value is sent on every release, not only the changed ones: an omitted secret is inherited from the LATEST
 * uploaded version, which may be a rolled-back one with a bad key.
 */
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Plain-text var on the version: `NAME=print,NAME=print`. */
export const SECRET_PRINTS_VAR = "KIT_SECRET_PRINTS";
/** Names (comma separated) or `all`: secrets whose live value was never compared may take the vault value once. */
export const SECRETS_ADOPT_ENV = "KIT_SECRETS_ADOPT";

export interface WorkerSecrets {
  /** Name -> value from the vault. */
  values: Record<string, string>;
  /** Names the Worker must hold: one absent here stays as it is on the Worker, one absent on both sides stops. */
  required?: string[];
  /** Name -> reason: the Worker holds another value than the vault on purpose. Never sent. */
  hold?: Record<string, string>;
}

/** What the live version shows: its secret names and the prints it carries. */
export interface LiveSecrets {
  names: string[];
  prints: Record<string, string>;
  /** Prints of the values themselves, for the names no release compared yet (`./secret-session.ts`). */
  session?: Record<string, string>;
  /** Why there is no session print. */
  sessionProblem?: string;
}

export interface SecretPlan {
  send: Record<string, string>;
  prints: Record<string, string>;
  changed: string[];
  added: string[];
  /** No release compared them before; the Worker holds the vault's value. */
  matched: string[];
  /** No release compared them before; the Worker holds another value than the vault, maybe on purpose. */
  differs: string[];
  /** On the Worker, never compared with the vault: may differ on purpose. */
  unknown: string[];
  /** Why the unknown ones could not be compared now. */
  unknownWhy?: string;
  /** Required, no value here, the Worker keeps its own. */
  kept: string[];
  /** Required and nowhere. */
  missing: string[];
  held: string[];
  /** On the Worker, with no value here and not in the spec: nothing notices when it is outdated. */
  unlisted: string[];
}

export const PRINT_LENGTH = 16;
/** Keyed by Worker and name, so equal values do not show as equal; 64 bits tell versions apart. */
export const secretPrint = (worker: string, name: string, value: string): string =>
  createHmac("sha256", `${worker}/${name}`).update(value).digest("hex").slice(0, PRINT_LENGTH);

export const formatPrints = (prints: Record<string, string>): string =>
  Object.entries(prints)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, print]) => `${name}=${print}`)
    .join(",");

export const parsePrints = (text: string): Record<string, string> =>
  Object.fromEntries(
    text.split(",").flatMap((entry) => {
      const [name, print] = entry.split("=");
      return name && print ? [[name, print]] : [];
    }),
  );

/** Compares the vault with the live version (pure). */
export function planSecrets(worker: string, secrets: WorkerSecrets, live: LiveSecrets): SecretPlan {
  const hold = secrets.hold ?? {};
  const plan: SecretPlan = {
    send: {},
    prints: {},
    changed: [],
    added: [],
    matched: [],
    differs: [],
    unknown: [],
    kept: [],
    missing: [],
    held: Object.keys(hold),
    unlisted: [],
  };
  for (const [name, value] of Object.entries(secrets.values)) {
    if (!value || name in hold) continue;
    plan.send[name] = value;
    const print = secretPrint(worker, name, value);
    plan.prints[name] = print;
    if (!live.names.includes(name)) plan.added.push(name);
    else if (live.prints[name]) {
      if (live.prints[name] !== print) plan.changed.push(name);
    } else if (!live.session?.[name]) plan.unknown.push(name);
    else (live.session[name] === print ? plan.matched : plan.differs).push(name);
  }
  if (plan.unknown.length && live.sessionProblem) plan.unknownWhy = live.sessionProblem;
  for (const name of [...(secrets.required ?? []), ...plan.held])
    if (!plan.send[name]) (live.names.includes(name) ? plan.kept : plan.missing).push(name);
  plan.kept = plan.kept.filter((name) => !plan.held.includes(name));
  plan.unlisted = live.names.filter(
    (name) => !plan.send[name] && !plan.held.includes(name) && !plan.kept.includes(name),
  );
  return plan;
}

/** Why the release must stop before anything is uploaded; undefined = go. Names only. */
export function secretsProblem(worker: string, plan: SecretPlan, adopt = process.env[SECRETS_ADOPT_ENV] ?? "") {
  if (plan.missing.length)
    return `${worker}: secrets missing in the vault and on the Worker: ${plan.missing.join(", ")}. Nothing was uploaded.`;
  const adopted = adopt.split(",").map((name) => name.trim());
  const open = (names: string[]) => (adopted.includes("all") ? [] : names.filter((name) => !adopted.includes(name)));
  const [differs, unknown] = [open(plan.differs), open(plan.unknown)];
  if (differs.length || unknown.length)
    return (
      `${worker}: ${[
        ...(differs.length ? [`the Worker holds another value than the vault: ${differs.join(", ")}`] : []),
        ...(unknown.length
          ? [`never compared with the vault: ${unknown.join(", ")}${plan.unknownWhy ? ` (${plan.unknownWhy})` : ""}`]
          : []),
      ].join("; ")}. Nothing was uploaded. It may differ on purpose: list such a name under "hold" with the reason, ` +
      `then release once with ${SECRETS_ADOPT_ENV}=<names|all> to send the vault values.`
    );
  return undefined;
}

/** The release log line. Names only. */
export function describeSecrets(worker: string, plan: SecretPlan): string {
  const part = (label: string, names: string[]) => (names.length ? [`${label} ${names.join(", ")}`] : []);
  const notes = [
    ...part("CHANGED since the live version:", plan.changed),
    ...part("new:", plan.added),
    ...part("first compared now, same value:", plan.matched),
    ...part("first compared now, the vault value replaces another:", plan.differs),
    ...part("sent without a comparison:", plan.unknown),
    ...part("held on purpose, not sent:", plan.held),
    ...part("no value here, kept from the Worker:", plan.kept),
    ...part("ON THE WORKER BUT NOT COMPARED, add to the spec or remove:", plan.unlisted),
  ];
  return `${worker}: ${Object.keys(plan.send).length} secrets go with this version (${notes.join("; ") || "all as live"})`;
}

/** Writes the values to a private file for `--secrets-file`; `remove` deletes it (also call it after a failure). */
export function secretsFile(values: Record<string, string>): { path: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "kit-secrets-"));
  const path = join(dir, "secrets.json");
  writeFileSync(path, JSON.stringify(values), { mode: 0o600 });
  return { path, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

type SpecEntry = string | { command: string; optional?: boolean } | { hold: string };

/**
 * Reads a committed spec (no values in it) for shell deploy scripts: `{ "<NAME>": "<command that prints the value>" }`,
 * `{ "command": "...", "optional": true }` for a name the Worker can live without, `{ "hold": "<reason>" }` for one
 * that differs on purpose. A command that fails or prints nothing = no value here.
 */
export function readSecretSpec(file: string, cwd = process.cwd()): WorkerSecrets {
  const spec = JSON.parse(readFileSync(file, "utf8")) as Record<string, SpecEntry>;
  const out = { values: {}, required: [], hold: {} } as Required<WorkerSecrets>;
  for (const [name, entry] of Object.entries(spec)) {
    if (typeof entry === "object" && "hold" in entry) {
      if (!entry.hold) throw new Error(`${file}: ${name}: "hold" needs a reason`);
      out.hold[name] = entry.hold;
      continue;
    }
    const { command, optional } = typeof entry === "string" ? { command: entry, optional: false } : entry;
    if (!command) throw new Error(`${file}: ${name} needs a command or "hold"`);
    const child = spawnSync("sh", ["-c", command], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const value = child.status === 0 ? child.stdout.replace(/\r?\n$/, "") : "";
    if (value) out.values[name] = value;
    if (!optional) out.required.push(name);
  }
  return out;
}

/** The spec a Worker's comparison is turned on with: a committed file in the directory of its wrangler config. */
export const specName = (worker: string): string => `worker-secrets.${worker}.json`;

/** Reads the Worker's committed spec (commands run in `cwd`); undefined without one. A dry run asks no vault. */
export function committedSpec(worker: { cwd: string; name: string }, dryRun = false): WorkerSecrets | undefined {
  const file = join(worker.cwd, specName(worker.name));
  if (!existsSync(file)) return undefined;
  return dryRun ? { values: {} } : readSecretSpec(file, worker.cwd);
}
