import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// A platform repo installs only kit.json `platformModules` (no feedback, watch, cashbook...). Every runner entry it
// starts must load with just those: one static import of another module fails every job of that install at load
// ("Cannot find module", 2026-12-16). Optional modules load with `await import()`.
const root = resolve(import.meta.dir, "../..");
const kit = JSON.parse(readFileSync(join(root, "kit.json"), "utf8")) as { platformModules: string[] };
const ENTRIES = ["host/autopilot/src/main.ts", "host/cli/src/main.ts"];
const transpiler = new Bun.Transpiler({ loader: "ts" });

function resolveLocal(from: string, spec: string): string | undefined {
  const base = resolve(dirname(from), spec);
  for (const f of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")])
    if (existsSync(f) && statSync(f).isFile()) return f;
  return base; // missing file: reported below as outside the install
}

/** Files reached from `entry` by static imports (type-only imports are erased by the transpiler). */
function staticGraph(entry: string): Map<string, string> {
  const seen = new Map<string, string>([[entry, "(entry)"]]);
  const todo = [entry];
  while (todo.length) {
    const file = todo.pop() as string;
    if (!/\.(ts|tsx|js|mjs)$/.test(file) || !existsSync(file)) continue;
    for (const imp of transpiler.scanImports(readFileSync(file, "utf8").replace(/^#!.*/, ""))) {
      if (imp.kind === "dynamic-import" || !imp.path.startsWith(".")) continue;
      const dep = resolveLocal(file, imp.path);
      if (dep && !seen.has(dep)) {
        seen.set(dep, relative(root, file));
        todo.push(dep);
      }
    }
  }
  return seen;
}

function moduleOf(file: string): string | undefined {
  const rel = relative(root, file);
  // a module sits in a lane (core/, host/); a lane shim stands for the module of its name (lanes.ts)
  if (!rel.startsWith("core/") && !rel.startsWith("host/")) return undefined;
  const parts = rel.split("/");
  const nested = `${parts[1]}/${parts[2]}`;
  return kit.platformModules.includes(nested) ? nested : parts[1];
}

test("platformModules is the shape a platform repo installs", () => {
  expect(kit.platformModules).toContain("autopilot");
  expect(kit.platformModules).not.toContain("feedback");
});

for (const entry of ENTRIES)
  test(`${entry} loads in a platform install (static imports stay in platformModules)`, () => {
    const outside = [...staticGraph(join(root, entry))]
      .filter(([file]) => {
        const m = moduleOf(file);
        return m !== undefined && !kit.platformModules.includes(m);
      })
      .map(([file, from]) => `${relative(root, file)} <- ${from}`);
    expect(outside).toEqual([]);
  });
