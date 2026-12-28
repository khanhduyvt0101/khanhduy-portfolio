/**
 * An SDK the Kit ships (`kit/core/<module>`) that a package takes from a tarball in the repo instead
 * (`"@acme/watch": "file:../../vendor/acme-watch-0.2.0.tgz"`). `kit update` moves the Kit copy only, so the package
 * keeps the old code for ever while every sync says the product is current. A version compare cannot tell: the SDKs
 * change without a new version number. Every gate refuses it, `kit doctor` reports it.
 *
 * Kept on purpose: one line in `.kit/customizations.md` that names the tarball and the package.json, both in
 * backticks. It covers that package only, so another package that goes back to the tarball still fails.
 */
import { join, posix } from "node:path";
import { listFiles } from "../../gates/src/index.ts";
import { readText } from "./fsx.ts";
import type { Manifest } from "./manifest.ts";

const SKIP = /^(?:kit|\.kit)\/|(?:^|\/)(?:node_modules|fixtures?)\//;
const TARBALL = /^file:(.+\.(?:tgz|tar\.gz))$/;
const FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;

export interface FrozenSdk {
  /** repo-relative package.json */
  path: string;
  dependency: string;
  tarball: string;
  module: string;
}

/** The offending dependencies in the package.json files among `files`; `read` returns a file's text or null. */
export function findFrozenSdks(
  files: string[],
  modules: string[],
  read: (path: string) => string | null,
  notes: string | null,
): FrozenSdk[] {
  const shipped = new Set(modules.map((id) => id.split("/")[0]));
  const lines = (notes ?? "").split("\n");
  const found: FrozenSdk[] = [];
  for (const path of files) {
    if (SKIP.test(path) || posix.basename(path) !== "package.json") continue;
    let pkg: Partial<Record<(typeof FIELDS)[number], Record<string, unknown>>> | null;
    try {
      pkg = JSON.parse(read(path) ?? "null");
    } catch {
      continue;
    }
    for (const field of FIELDS)
      for (const [dependency, spec] of Object.entries(pkg?.[field] ?? {})) {
        const module = dependency.split("/").at(-1) ?? "";
        const file = typeof spec === "string" ? TARBALL.exec(spec)?.[1] : undefined;
        if (!file || !shipped.has(module)) continue;
        const tarball = posix.basename(file);
        if (lines.some((l) => l.includes(`\`${tarball}\``) && l.includes(`\`${path}\``))) continue;
        found.push({ path, dependency, tarball, module });
      }
  }
  return found;
}

export function frozenSdks(root: string, manifest: Manifest): FrozenSdk[] {
  return findFrozenSdks(
    listFiles(root),
    Object.keys(manifest.modules),
    (path) => readText(join(root, path)),
    readText(join(root, ".kit", "customizations.md")),
  );
}

/** One line for the gate or doctor: what is wrong and what to do; null when clean. */
export function frozenSdkMessage(found: FrozenSdk[]): string | null {
  if (!found.length) return null;
  const names = found.map((f) => `${f.path} (${f.dependency} from ${f.tarball})`);
  const modules = [...new Set(found.map((f) => `@kit/${f.module}`))];
  return (
    `an SDK of the Kit frozen in a tarball, no kit update reaches it: ${names.join(", ")}. Depend on ` +
    `${modules.join(", ")} (the copy under kit/core), or name the tarball and the package.json with the reason on ` +
    "one line of .kit/customizations.md"
  );
}
