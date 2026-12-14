import { expect, test } from "bun:test";
import { supportChatGaps, supportChatPermissions, withSupportChat } from "./src/csp.ts";
import { scanText } from "./src/csp-check.ts";

const DESK = "https://desk.example.com";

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
