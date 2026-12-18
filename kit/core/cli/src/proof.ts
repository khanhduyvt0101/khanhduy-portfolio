/**
 * Proof binding (standard `deploy.md` rule 2, `release-contract.md` rule 7): a passed full gate stands for a release
 * only when FIVE things are the same as when it passed: the product tree, the gate config, the lockfile, the
 * toolchain of the machine and the Kit version. Otherwise the gate runs again (its step cache keeps the passes whose
 * own inputs did not change, so a re-proof of an unchanged tree on a new toolchain costs the steps, not a guess).
 *
 * The tree hash already covers tracked config, lockfiles and the vendored kit; they are named again on their own so
 * `kit release plan` can say WHICH part differs from the last recorded proof. The toolchain is not in the tree:
 * `bun <version> <os>-<arch>` of this machine plus the host's `KIT_TOOLCHAIN` (e.g. an Xcode version), so passes of
 * different machines or tool versions never stand for each other.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileHash, listFiles, sha256 } from "../../gates/src/files.ts";

export interface ProofParts {
  gate: string;
  tree: string;
  gateConfig: string;
  lock: string;
  toolchain: string;
  kit: string;
}

const LOCKFILES = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"];
const PARTS: (keyof ProofParts)[] = ["gate", "tree", "gateConfig", "lock", "toolchain", "kit"];

/** This machine's toolchain as it enters the proof key. */
export function toolchainKey(env: Record<string, string | undefined> = process.env): string {
  const extra = env.KIT_TOOLCHAIN?.trim();
  return [`bun ${Bun.version}`, `${process.platform}-${process.arch}`, ...(extra ? [extra] : [])].join("; ");
}

/** Hash of every non-ignored file of the working tree (committed or not). */
export function treeHash(root: string): string {
  const files = listFiles(root).sort();
  return sha256(files.map((f) => `${f} ${fileHash(root, f)}`).join("\n"));
}

const hashFiles = (root: string, files: string[]) =>
  sha256(
    files
      .filter((f) => existsSync(join(root, f)) && statSync(join(root, f)).isFile())
      .map((f) => `${f} ${fileHash(root, f)}`)
      .join("\n"),
  );

/** The gate's config: kit.config.ts and the installed packs' gate lists (pack.json). */
function gateConfigHash(root: string): string {
  const packs = join(root, ".kit", "packs");
  const packFiles = existsSync(packs)
    ? readdirSync(packs)
        .sort()
        .map((id) => join(".kit", "packs", id, "pack.json"))
    : [];
  return hashFiles(root, ["kit.config.ts", "kit.config.js", "kit.config.json", ...packFiles]);
}

/** Kit version of the tree: the manifest's kit commit (else version), or `-` outside a product. */
export function kitVersion(root: string): string {
  try {
    const m = JSON.parse(readFileSync(join(root, ".kit", "manifest.json"), "utf8")) as {
      kit?: { commit?: string; version?: string };
    };
    return m.kit?.commit || m.kit?.version || "-";
  } catch {
    return "-";
  }
}

export function proofParts(
  root: string,
  gate: string,
  tree = treeHash(root),
  env: Record<string, string | undefined> = process.env,
): ProofParts {
  return {
    gate,
    tree,
    gateConfig: gateConfigHash(root),
    lock: hashFiles(root, LOCKFILES),
    toolchain: toolchainKey(env),
    kit: kitVersion(root),
  };
}

/** The proof key: every part, in a fixed order. */
export function proofKey(parts: ProofParts): string {
  return sha256(`gate-proof-v2\n${PARTS.map((k) => `${k}=${parts[k]}`).join("\n")}`);
}

/** Names of the parts that differ between two proofs (`gate` and `tree` included). */
export function proofDiff(a: ProofParts, b: ProofParts): string[] {
  return PARTS.filter((k) => a[k] !== b[k]);
}
