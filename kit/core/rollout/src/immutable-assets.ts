import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";

/** Copy only explicitly immutable namespaces between disposable release artifacts, never replace bytes. */
export function mergeImmutableAssets(target: string, source: string, namespaces: readonly string[]): void {
  const from = realpathSync(source);
  const to = realpathSync(target);
  if (from === to || from.startsWith(to + sep) || to.startsWith(from + sep))
    throw new Error("asset artifacts must be disjoint");
  if (!namespaces.length) throw new Error("name at least one immutable asset namespace");
  for (const prefix of namespaces) {
    const parts = prefix.split("/");
    if (parts.some((p) => !/^[\w.-]+$/.test(p) || p === "." || p === ".."))
      throw new Error(`invalid immutable namespace: ${prefix}`);
    let src = from;
    let dst = to;
    for (const part of parts) {
      src = resolve(src, part);
      dst = resolve(dst, part);
      if (!lstatSync(src).isDirectory() || lstatSync(dst, { throwIfNoEntry: false })?.isDirectory() === false)
        throw new Error(`immutable namespace is not a real directory: ${prefix}`);
      mkdirSync(dst, { recursive: true });
    }
    const copy = (input: string, output: string, path: string) => {
      const stat = lstatSync(input);
      const existing = lstatSync(output, { throwIfNoEntry: false });
      if (stat.isDirectory() && (!existing || existing.isDirectory())) {
        mkdirSync(output, { recursive: true });
        for (const name of readdirSync(input)) copy(join(input, name), join(output, name), `${path}/${name}`);
      } else if (stat.isFile() && !path.endsWith(".map")) {
        if (!existing) copyFileSync(input, output);
        else if (!existing.isFile() || !readFileSync(input).equals(readFileSync(output)))
          throw new Error(`immutable asset collision: ${path}`);
      } else if (!stat.isFile()) throw new Error(`invalid immutable asset: ${path}`);
    };
    for (const name of readdirSync(src)) copy(join(src, name), join(dst, name), `${prefix}/${name}`);
  }
}
