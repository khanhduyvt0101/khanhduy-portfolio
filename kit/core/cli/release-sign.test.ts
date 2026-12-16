import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "./src/args.ts";
import { loadKit, resolveKit, signedKit } from "./src/kitsource.ts";
import { RELEASE_EXIT, releaseKeyDeps, SIG_FILE, signTree, treeDigest, verifyTree } from "./src/release-sign.ts";

// Why these tests (testing.md rule 2): the release signature is what stands between a tampered download and code a
// buyer's `kit update` runs. Pinned: both algorithms are required from ONE pinned key, any changed or added file,
// another version or a link refuses, local state (.git, .kit, node_modules) does not, and no key pinned = off.

const dirs: string[] = [];
// every test leaves the deps as it found them (bun runs all test files in one process)
const { keys: pinnedKeysDep, enforced: enforcedDep } = releaseKeyDeps;
afterEach(() => {
  releaseKeyDeps.keys = pinnedKeysDep;
  releaseKeyDeps.enforced = enforcedDep;
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function pair() {
  const ed = generateKeyPairSync("ed25519");
  const pq = generateKeyPairSync("ml-dsa-65");
  const b64 = (k: { export: (o: object) => Buffer | string }, type: string) =>
    (k.export({ type, format: "der" }) as Buffer).toString("base64");
  return {
    pub: { ed25519: b64(ed.publicKey, "spki"), mldsa65: b64(pq.publicKey, "spki") },
    priv: { ed25519: b64(ed.privateKey, "pkcs8"), mldsa65: b64(pq.privateKey, "pkcs8") },
  };
}

function tree(version = "1.2.3") {
  const root = mkdtempSync(join(tmpdir(), "kit-sig-"));
  dirs.push(root);
  writeFileSync(join(root, "kit.json"), JSON.stringify({ name: "acme-kit", version }));
  mkdirSync(join(root, "core", "cli"), { recursive: true });
  writeFileSync(join(root, "core", "cli", "main.ts"), "console.log(1)\n");
  writeFileSync(join(root, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
  return root;
}

const key = pair();
const other = pair();

describe("release signatures", () => {
  test("a tree signed by a pinned key verifies; local state does not count; any changed file refuses", () => {
    const root = tree();
    writeFileSync(join(root, SIG_FILE), signTree(root, [key.priv]));
    expect(verifyTree(root, [other.pub, key.pub])).toMatchObject({ name: "acme-kit", version: "1.2.3" });
    for (const d of [".git", ".kit", "node_modules", "core/node_modules"])
      mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, ".kit", "license.json"), "{}");
    writeFileSync(join(root, "core", "node_modules", "x.js"), "x");
    expect(verifyTree(root, [key.pub])).not.toBeNull();

    const refused = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return (e as { code?: number }).code;
      }
      return 0;
    };
    writeFileSync(join(root, "core", "cli", "main.ts"), "console.log(2)\n");
    expect(refused(() => verifyTree(root, [key.pub]))).toBe(RELEASE_EXIT);
    writeFileSync(join(root, "core", "cli", "main.ts"), "console.log(1)\n");
    writeFileSync(join(root, "core", "cli", "extra.ts"), "planted\n");
    expect(refused(() => verifyTree(root, [key.pub]))).toBe(RELEASE_EXIT);
    rmSync(join(root, "core", "cli", "extra.ts"));
    chmodSync(join(root, "run.sh"), 0o644);
    expect(refused(() => verifyTree(root, [key.pub]))).toBe(RELEASE_EXIT);
    chmodSync(join(root, "run.sh"), 0o755);
    symlinkSync("/etc/passwd", join(root, "core", "link"));
    expect(refused(() => verifyTree(root, [key.pub]))).toBe(RELEASE_EXIT);
    rmSync(join(root, "core", "link"));
    expect(verifyTree(root, [key.pub])).not.toBeNull();
    // another key, or no key pinned at all
    expect(refused(() => verifyTree(root, [other.pub]))).toBe(RELEASE_EXIT);
    expect(verifyTree(root, [])).toBeNull();
  });

  test("both algorithms from the same key are required; the signed version must be the tree's", () => {
    const root = tree();
    // Ed25519 of the pinned key with ML-DSA-65 of another one: refused
    const mixed = JSON.parse(signTree(root, [key.priv]));
    mixed.signatures[0].mldsa65 = JSON.parse(signTree(root, [other.priv])).signatures[0].mldsa65;
    writeFileSync(join(root, SIG_FILE), JSON.stringify(mixed));
    expect(() => verifyTree(root, [key.pub])).toThrow(/no Ed25519 \+ ML-DSA-65 signature pair/);
    // a signed older version replayed under a newer kit.json: refused
    writeFileSync(join(root, SIG_FILE), signTree(root, [key.priv]));
    writeFileSync(join(root, "kit.json"), JSON.stringify({ name: "acme-kit", version: "1.2.4" }));
    expect(() => verifyTree(root, [key.pub])).toThrow(/signed acme-kit@1.2.3/);
    // the signature file is not part of its own digest
    const before = treeDigest(root);
    writeFileSync(join(root, SIG_FILE), "{}");
    expect(treeDigest(root)).toBe(before);
  });

  test("a --kit source is used only when signed by a key this CLI pins (KIT_SOURCE too)", () => {
    const signed = tree();
    writeFileSync(join(signed, SIG_FILE), signTree(signed, [key.priv]));
    const unsigned = tree();
    const keys = releaseKeyDeps.keys;
    const enforced = releaseKeyDeps.enforced;
    releaseKeyDeps.enforced = () => true; // as in a product's vendored CLI
    releaseKeyDeps.keys = () => [key.pub];
    try {
      expect(resolveKit(parseArgs(["update", "--kit", signed]), signed, null).root).toBe(signed);
      expect(() => resolveKit(parseArgs(["update", "--kit", unsigned]), unsigned, null)).toThrow(
        /not a signed release/,
      );
      process.env.KIT_SOURCE = unsigned;
      expect(() => resolveKit(parseArgs(["update"]), unsigned, null)).toThrow(/not a signed release/);
    } finally {
      delete process.env.KIT_SOURCE;
      releaseKeyDeps.keys = keys;
    }
    // a refused checkout in the product's cache is deleted (the next run fetches it again)
    const product = tree();
    const cached = join(product, ".kit", "cache", "upstream", "1.2.3");
    mkdirSync(cached, { recursive: true });
    writeFileSync(join(cached, "kit.json"), JSON.stringify({ name: "acme-kit", version: "1.2.3" }));
    releaseKeyDeps.keys = () => [key.pub];
    try {
      expect(() => signedKit(loadKit(cached), product)).toThrow(/not a signed release/);
      expect(existsSync(cached)).toBe(false);
    } finally {
      releaseKeyDeps.keys = keys;
    }
    // a malformed pin list is no "off": it refuses
    releaseKeyDeps.keys = () => [{ ed25519: key.pub.ed25519 }];
    try {
      expect(() => resolveKit(parseArgs(["update", "--kit", signed]), signed, null)).toThrow(/malformed/);
    } finally {
      releaseKeyDeps.keys = keys;
    }
    // nothing pinned (the source kit): any checkout, as before
    releaseKeyDeps.keys = () => [];
    expect(resolveKit(parseArgs(["update", "--kit", unsigned]), unsigned, null).root).toBe(unsigned);
    // a kit checkout's own CLI (not a product's vendored copy) checks sources only on `kit release verify`
    releaseKeyDeps.enforced = enforced;
    releaseKeyDeps.keys = () => [key.pub];
    try {
      expect(resolveKit(parseArgs(["update", "--kit", unsigned]), unsigned, null).root).toBe(unsigned);
    } finally {
      releaseKeyDeps.keys = keys;
    }
  });
});
