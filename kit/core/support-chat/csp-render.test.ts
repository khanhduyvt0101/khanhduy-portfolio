import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRepo, findRender, isRenderer, scanText } from "./src/csp-check.ts";

const DESK = "https://desk.example.com";
const tmp = mkdtempSync(join(tmpdir(), "csp-render-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// A build script that renders the policy from values: the shape a product had to rewrite by hand to pass the check.
const RENDERER = `import os, sys
from pathlib import Path
CHAT = 'https://desk.example.com'
SOCKET = 'wss://desk.example.com'
def main(out, values):
    csp = ("default-src 'none'; script-src 'self' " + CHAT + "; style-src 'self' " + CHAT + "; img-src 'self' " + values['API_ORIGIN'] + " " + CHAT + "; media-src 'self' " + CHAT + "; font-src 'self' " + CHAT + "; connect-src 'self' " + values['API_ORIGIN'] + " " + CHAT + " " + SOCKET + "; frame-src " + CHAT)
    Path(out).mkdir(parents=True, exist_ok=True)
    (Path(out) / '_headers').write_text('/*\\n  Content-Security-Policy: ' + csp + '\\n  Permissions-Policy: camera=("https://desk.example.com"), microphone=("https://desk.example.com")\\n')
main(sys.argv[1], {'API_ORIGIN': os.environ['API_ORIGIN']})
`;

function repo(name: string, files: Record<string, string>): string {
  const dir = join(tmp, name);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  Bun.spawnSync(["git", "add", "-A"], { cwd: dir });
  return dir;
}

test("csp check: a quoted key inside a concatenated expression is part of the expression", () => {
  const line = `csp = "default-src 'none'; script-src 'self' " + CHAT + "; style-src 'self' " + CHAT + "; img-src 'self' " + values['API'] + " " + CHAT + "; media-src 'self' " + CHAT + "; font-src 'self' " + CHAT + "; connect-src 'self' " + env["API"] + " " + CHAT + " wss://desk.example.com; frame-src " + CHAT`;
  expect(scanText(`CHAT = 'https://desk.example.com'\n${line}`, DESK)).toEqual([]);
  // still red when the desk really is missing next to such an expression
  const missing = line.replace(
    `img-src 'self' " + values['API'] + " " + CHAT + ";`,
    `img-src 'self' " + values['API'] + ";`,
  );
  expect(scanText(`CHAT = 'https://desk.example.com'\n${missing}`, DESK).map((g) => g.gap)).toEqual(["img-src"]);
});

test("csp check: with a render command the rendered _headers is checked and the renderer is not parsed", () => {
  const dir = repo("rendered", { "scripts/render.py": RENDERER, "kit.config.ts": "export default {};\n" });
  expect(isRenderer(RENDERER)).toBe(true);
  const render = "API_ORIGIN=https://api.example.com python3 scripts/render.py {out}";
  const ok = checkRepo(dir, DESK, render);
  expect(ok.gaps).toEqual([]);
  expect(ok.files).toEqual(["render:_headers"]);
  // the rendered artifact is what counts: a render that drops the desk from a directive is red
  const bad = repo("rendered-bad", {
    "scripts/render.py": RENDERER.replace(`"; frame-src " + CHAT`, `"; frame-src 'none'"`),
  });
  expect(checkRepo(bad, DESK, render).gaps.map((g) => `${g.file} ${g.gap}`)).toEqual(["render:_headers frame-src"]);
  // a second header writer the command does not run is still parsed
  const other = repo("rendered-other", {
    "scripts/render.py": RENDERER,
    "scripts/other.py": `(out / '_headers').write_text("Content-Security-Policy: default-src 'self'; script-src 'self'")\n`,
  });
  expect(checkRepo(other, DESK, render).gaps.map((g) => g.file)).toContain("scripts/other.py");
});

test("csp check: a failing render, or one that writes no policy, is a gap, never a silent pass", () => {
  const dir = repo("render-fails", { "scripts/render.py": RENDERER });
  const failed = checkRepo(dir, DESK, "python3 scripts/render.py {out}"); // API_ORIGIN unset -> KeyError
  expect(failed.gaps).toHaveLength(1);
  expect(failed.gaps[0]?.gap).toMatch(/^render failed \(exit 1\)/);
  const empty = checkRepo(dir, DESK, "mkdir -p {out} && echo hi > {out}/index.html");
  expect(empty.gaps.map((g) => g.gap)).toEqual(["render wrote no header file with a policy into {out}"]);
});

test("csp check: the render command comes from --render, the env, then supportDeskRender in kit.config.ts", () => {
  const dir = repo("render-config", {
    "kit.config.ts": `export default defineConfig({\n  supportDesk: "${DESK}",\n  supportDeskRender: "API_ORIGIN=https://api.example.com python3 scripts/render.py {out}",\n});\n`,
  });
  expect(findRender(dir, [], {})).toBe("API_ORIGIN=https://api.example.com python3 scripts/render.py {out}");
  expect(findRender(dir, [], { KIT_SUPPORT_DESK_RENDER: "x {out}" })).toBe("x {out}");
  expect(findRender(dir, ["--render", "y {out}"], { KIT_SUPPORT_DESK_RENDER: "x {out}" })).toBe("y {out}");
  expect(findRender(repo("no-render", { "kit.config.ts": "export default {};\n" }), [], {})).toBeNull();
});
