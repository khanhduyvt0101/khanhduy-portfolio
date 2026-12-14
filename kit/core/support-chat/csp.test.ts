import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { supportChatGaps, supportChatPermissions, withSupportChat } from "./src/csp.ts";
import { headerFiles, scanText } from "./src/csp-check.ts";

const DESK = "https://desk.example.com";

test("the source check ignores stale untracked headers without ignoring tracked or rendered policies", () => {
  const root = mkdtempSync(join(tmpdir(), "kit-csp-sources-"));
  try {
    mkdirSync(join(root, "public"));
    mkdirSync(join(root, "build", "client"), { recursive: true });
    writeFileSync(join(root, "package.json"), "{}");
    const policy = "/*\n  Permissions-Policy: camera=()\n";
    writeFileSync(join(root, "public", "_headers"), policy);
    writeFileSync(join(root, "build", "client", "_headers"), policy);
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", root, ...args]).exitCode;
    expect(git("init", "-q")).toBe(0);
    expect(git("add", "package.json", "public/_headers")).toBe(0);
    expect(headerFiles(root)).toEqual(["public/_headers"]);
    expect(scanText(policy, DESK, "render:_headers").map(({ gap }) => gap)).toEqual(["Permissions-Policy camera"]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("commented policies and commented helper calls do not affect live sources", () => {
  const source = [
    `// Content-Security-Policy: img-src 'none'`,
    `/* Example: withSupportChat()`,
    `   script-src 'none' */`,
    `headers.set("Content-Security-Policy", "connect-src 'self' https://desk.example.com");`,
  ].join("\n");
  expect(scanText(source, DESK, "headers.ts")).toEqual([{ file: "headers.ts", line: 4, gap: "connect-src wss" }]);
});

test("csp: withSupportChat adds the desk to every chat directive, from default-src where missing; gaps then empty", () => {
  const csp = withSupportChat("default-src 'none'; script-src 'self'; style-src 'self' 'sha256-x'; img-src *", DESK);
  expect(csp).toContain("script-src 'self' https://desk.example.com");
  expect(csp).toContain("style-src 'self' 'sha256-x' https://desk.example.com");
  expect(csp).toContain("img-src *");
  expect(csp).toContain("connect-src https://desk.example.com wss://desk.example.com");
  expect(csp).toContain("frame-src https://desk.example.com");
  expect(supportChatGaps(DESK, csp)).toEqual([]);
  expect(supportChatGaps(DESK, "default-src 'self'; script-src 'self' https://desk.example.com")).toContain(
    "style-src",
  );
});

test("csp: permissions keep the product's own rules and allow microphone/camera for the desk", () => {
  const pp = supportChatPermissions(DESK, "camera=(), geolocation=()");
  expect(pp).toBe(
    'microphone=(self "https://desk.example.com"), camera=(self "https://desk.example.com"), geolocation=()',
  );
  expect(supportChatGaps(DESK, null, pp)).toEqual([]);
  expect(supportChatGaps(DESK, null, "camera=(), microphone=()")).toEqual([
    "Permissions-Policy microphone",
    "Permissions-Policy camera",
  ]);
});

test("csp check: header sources in the styles products use (array, template, _headers, concatenation)", () => {
  const ts = `const chat = "https://desk.example.com";
const socket = "wss://desk.example.com";
export const csp = [
  "default-src 'self'",
  \`script-src 'self' \${chat}\`,
  "style-src 'self' 'unsafe-inline'",
  ["connect-src 'self'", chat, socket].join(" "),
].join("; ");`;
  expect(scanText(ts, DESK, "csp.ts").map((g) => `${g.line} ${g.gap}`)).toEqual([
    "6 style-src",
    "4 img-src (falls back to default-src)",
    "4 media-src (falls back to default-src)",
    "4 frame-src (falls back to default-src)",
    "4 font-src (falls back to default-src)",
  ]);
  const headers = "/*\n  Permissions-Policy: camera=(), microphone=()\n";
  expect(scanText(headers, DESK).map((g) => g.gap)).toEqual([
    "Permissions-Policy camera",
    "Permissions-Policy microphone",
  ]);
  const py = `CHAT = 'https://desk.example.com'
csp = "default-src 'none'; script-src 'self' " + CHAT + "; style-src 'self'; img-src 'self' " + CHAT + "; media-src * ; connect-src 'self' " + CHAT + " wss://desk.example.com; frame-src " + CHAT + "; font-src 'self' " + CHAT`;
  expect(scanText(py, DESK).map((g) => g.gap)).toEqual(["style-src"]);
  expect(scanText("const p = withSupportChat(\"default-src 'none'\", desk);", DESK)).toEqual([]);
  expect(
    scanText(`res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");`, DESK),
  ).toEqual([]);
});
