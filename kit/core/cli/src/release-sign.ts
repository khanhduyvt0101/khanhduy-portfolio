/**
 * Hybrid release signatures (standard `crypto.md`, "Kit releases"): a kit tree that a seller publishes carries
 * `release.sig.json` at its root. It signs one statement `{format, name, version, digest}` twice, with Ed25519 and
 * with ML-DSA-65 (FIPS 204), and a tree is accepted only when BOTH signatures verify with the SAME key entry of
 * `release-keys.json` next to this file: forging it needs a break of both algorithms.
 *
 * The keys are those of the CLI that runs (a product's own `kit/core/cli`), never the downloaded tree's, and nothing in
 * the environment or the project turns the check off: the only switch is that file (empty = off, the source kit; set
 * when an edition is built). A tree is checked every time it is used as an update or install source (`kit update`,
 * `--kit <dir>`, a cached upstream checkout), before any of its code runs. A new key list arrives inside a verified
 * tree; the edition keeps the signing key of that release in its own list, so the new CLI accepts it too.
 *
 * Digest: sha256 over `<x|-> <sha256 of the file> <path>` lines of every file, sorted by path, except `.git/` and
 * `.kit/` at the root, every `node_modules/` and `.DS_Store`, and the signature file itself. A symlink anywhere
 * refuses the tree (the kit installs no links). It is the same line format the edition build hashes trees with.
 */
import { createHash, createPublicKey, type KeyObject, sign, verify } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pinned from "./release-keys.json" with { type: "json" };
import { KitError } from "./result.ts";

export const SIG_FILE = "release.sig.json";
export const SIG_FORMAT = "kit-release-1";
/** Exit code of a refused tree (licence codes are 10-14). */
export const RELEASE_EXIT = 15;

export interface ReleaseKey {
  /** SubjectPublicKeyInfo DER, base64 */
  ed25519: string;
  mldsa65: string;
  note?: string;
}
export interface Statement {
  format: string;
  name: string;
  version: string;
  digest: string;
}

/**
 * Replaced in tests: the pinned list, and whether sources are checked at load. They are when this CLI is a product's
 * vendored copy (`<product>/kit/core/cli`: no kit.json above it), the CLI a buyer's `kit update` runs. A kit
 * checkout's own CLI (the unpacked kit, its tests, a maintainer) runs its own tree, and its fixture kits are unsigned:
 * it checks only on `kit release verify`.
 */
export const releaseKeyDeps = {
  keys: (): unknown => (pinned as { keys?: unknown }).keys,
  enforced: (): boolean => !existsSync(join(import.meta.dir, "..", "..", "..", "kit.json")),
};

/** The pinned list; a malformed entry or list refuses (never read as "no key" = signatures off). */
export function pinnedKeys(): ReleaseKey[] {
  const keys = releaseKeyDeps.keys();
  if (keys === undefined || (Array.isArray(keys) && keys.length === 0)) return [];
  if (!Array.isArray(keys) || keys.some((k) => typeof k?.ed25519 !== "string" || typeof k?.mldsa65 !== "string"))
    throw new KitError("release-keys.json is malformed: every entry needs ed25519 and mldsa65", RELEASE_EXIT);
  return keys as ReleaseKey[];
}

/** One line per key: what `kit release keys` prints and the website lists. */
export const fingerprint = (k: ReleaseKey): string =>
  createHash("sha256").update(Buffer.from(k.ed25519, "base64")).update(Buffer.from(k.mldsa65, "base64")).digest("hex");

const SKIP_ANY = new Set(["node_modules", ".DS_Store"]);
const SKIP_ROOT = new Set([".git", ".kit", SIG_FILE]);

export function treeDigest(root: string): string {
  const lines: [string, string][] = [];
  const visit = (rel: string) => {
    for (const name of readdirSync(join(root, rel)).sort()) {
      if (SKIP_ANY.has(name) || (!rel && SKIP_ROOT.has(name))) continue;
      const path = rel ? `${rel}/${name}` : name;
      // control characters would make the line list ambiguous; a released kit has none
      // biome-ignore lint/suspicious/noControlCharactersInRegex: that is the check
      if (/[\u0000-\u001f\u007f]/.test(name))
        throw new KitError(`${JSON.stringify(path)}: a control character in a name`, RELEASE_EXIT);
      const st = lstatSync(join(root, path));
      if (st.isSymbolicLink()) throw new KitError(`${path} is a symbolic link: a released kit has none`, RELEASE_EXIT);
      if (st.isDirectory()) visit(path);
      else if (st.isFile()) {
        const hash = createHash("sha256")
          .update(readFileSync(join(root, path)))
          .digest("hex");
        lines.push([path, `${st.mode & 0o100 ? "x" : "-"} ${hash} ${path}\n`]);
      }
    }
  };
  visit("");
  lines.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash("sha256")
    .update(lines.map((l) => l[1]).join(""))
    .digest("hex");
}

function publicKey(b64: string): KeyObject {
  return createPublicKey({ key: Buffer.from(b64, "base64"), format: "der", type: "spki" });
}

/** Both signatures of one entry over the statement bytes; a key this Bun cannot load refuses (never skips). */
function signedBy(bytes: Buffer, sig: { ed25519?: unknown; mldsa65?: unknown }, key: ReleaseKey): boolean {
  if (typeof sig.ed25519 !== "string" || typeof sig.mldsa65 !== "string") return false;
  let ed: KeyObject;
  let pq: KeyObject;
  try {
    ed = publicKey(key.ed25519);
    pq = publicKey(key.mldsa65);
  } catch (e) {
    throw new KitError(
      `cannot load the release keys (${e instanceof Error ? e.message : e}): this Bun has no ML-DSA-65; update Bun`,
      RELEASE_EXIT,
    );
  }
  if (ed.asymmetricKeyType !== "ed25519" || pq.asymmetricKeyType !== "ml-dsa-65") return false;
  try {
    return (
      verify(null, bytes, ed, Buffer.from(sig.ed25519, "base64")) &&
      verify(null, bytes, pq, Buffer.from(sig.mldsa65, "base64"))
    );
  } catch {
    return false;
  }
}

/**
 * Check a kit tree against `keys` (default: this CLI's pinned keys). Returns null when no key is pinned (signatures
 * off), else the statement; throws KitError(RELEASE_EXIT) when the tree is unsigned, signed by no pinned key, or
 * differs from what was signed.
 */
export function verifyTree(root: string, keys: ReleaseKey[] = pinnedKeys()): Statement | null {
  if (!keys.length) return null;
  const refuse = (why: string) =>
    new KitError(`${root}: not a signed release of this kit (${why}); nothing from it was used`, RELEASE_EXIT, {
      root,
    });
  let file: { statement?: unknown; signatures?: unknown };
  try {
    file = JSON.parse(readFileSync(join(root, SIG_FILE), "utf8"));
  } catch {
    throw refuse(`no readable ${SIG_FILE}`);
  }
  if (!file || typeof file.statement !== "string" || !Array.isArray(file.signatures) || file.signatures.length > 8)
    throw refuse(`malformed ${SIG_FILE}`);
  const bytes = Buffer.from(file.statement, "utf8");
  const sigs = file.signatures as { ed25519?: unknown; mldsa65?: unknown }[];
  if (!sigs.some((s) => s && keys.some((k) => signedBy(bytes, s, k))))
    throw refuse("no Ed25519 + ML-DSA-65 signature pair of a trusted key");
  let st: Statement;
  try {
    st = JSON.parse(file.statement) as Statement;
  } catch {
    throw refuse("malformed statement");
  }
  let kit: { name?: unknown; version?: unknown } = {};
  try {
    kit = JSON.parse(readFileSync(join(root, "kit.json"), "utf8"));
  } catch {
    throw refuse("no kit.json");
  }
  if (!st || typeof st.name !== "string" || typeof st.version !== "string") throw refuse("malformed statement");
  if (st.format !== SIG_FORMAT) throw refuse(`unknown format ${String(st.format)}`);
  if (st.name !== kit.name || st.version !== kit.version)
    throw refuse(`signed ${st.name}@${st.version}, the tree says ${String(kit.name)}@${String(kit.version)}`);
  if (st.digest !== treeDigest(root)) throw refuse("its files differ from the signed ones");
  return st;
}

/**
 * The signature file for a tree (the seller's release step). `privateKeys` = PKCS#8 DER base64 pairs; every pair
 * signs (overlapping keys during a rotation).
 */
export function signTree(root: string, privateKeys: { ed25519: string; mldsa65: string }[]): string {
  const kit = JSON.parse(readFileSync(join(root, "kit.json"), "utf8")) as { name: string; version: string };
  const statement = JSON.stringify({
    format: SIG_FORMAT,
    name: kit.name,
    version: kit.version,
    digest: treeDigest(root),
  });
  const bytes = Buffer.from(statement, "utf8");
  const der = (b64: string) => ({ key: Buffer.from(b64, "base64"), format: "der" as const, type: "pkcs8" as const });
  const signatures = privateKeys.map((k) => ({
    ed25519: sign(null, bytes, der(k.ed25519)).toString("base64"),
    mldsa65: sign(null, bytes, der(k.mldsa65)).toString("base64"),
  }));
  return `${JSON.stringify({ statement, signatures }, null, 2)}\n`;
}
