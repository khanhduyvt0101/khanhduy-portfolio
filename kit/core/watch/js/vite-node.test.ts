/**
 * `@kit/watch/vite` must load in a Vite config that Node runs (Vite's default runtime), not only under Bun: Node
 * loads the TypeScript source by type stripping, which needs `.ts` import specifiers and erasable syntax only
 * (no parameter properties, enums or namespaces) in every file the entry imports.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ENTRY = join(import.meta.dir, "src/vite.ts");

/** The entry and every relative module it imports, transitively. */
function closure(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  const src = readFileSync(file, "utf8");
  for (const m of src.matchAll(/^(?:import|export)[^"']*from\s+["'](\.[^"']+)["']/gm))
    closure(resolve(dirname(file), m[1] as string), seen);
  return seen;
}

test("the vite entry's import closure is Node type-strippable", () => {
  const files = [...closure(ENTRY)];
  expect(files.length).toBeGreaterThan(1);
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    expect({ f, js: /from\s+["']\.[^"']+\.js["']/.test(src) }).toEqual({ f, js: false });
    expect({ f, paramProps: /constructor\([^)]*\b(private|public|protected|readonly)\s/.test(src) }).toEqual({
      f,
      paramProps: false,
    });
    expect({ f, enum: /^\s*(export\s+)?(const\s+)?enum\s/m.test(src) }).toEqual({ f, enum: false });
  }
});

test("Node imports @kit/watch/vite (when node is installed)", () => {
  const node = Bun.which("node");
  if (!node) return; // the static check above covers machines without Node
  const r = Bun.spawnSync([
    node,
    "-e",
    `import(${JSON.stringify(ENTRY)}).then((m) => console.log(typeof m.watchSourcemaps))`,
  ]);
  expect({ out: r.stdout.toString().trim(), err: r.stderr.toString().split("\n")[0] }).toEqual({
    out: "function",
    err: "",
  });
});
