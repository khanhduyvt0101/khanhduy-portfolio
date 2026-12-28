import { expect, test } from "bun:test";
import { Client, DEFAULT_IGNORE, EXTENSION_NOISE, extensionNoise } from "./src/core/client.ts";
import { chrome, createStackParser } from "./src/core/stack.ts";

const ignored = (m: string) => DEFAULT_IGNORE.some((p) => p.test(m));

test("link-scanner noise is ignored for every method name, real errors are not", () => {
  expect(ignored("Object Not Found Matching Id:1, MethodName:simulateEvent, ParamCount:1")).toBe(true);
  expect(ignored("Error: Object Not Found Matching Id:1, MethodName:update, ParamCount:4")).toBe(true);
  expect(ignored("Object Not Found")).toBe(false);
  expect(ignored("TypeError: cannot read properties of undefined (reading 'update')")).toBe(false);
});

// A Client whose sender records what reaches the wire.
function client(ignore: RegExp[]) {
  const sent: string[] = [];
  const c = new Client(
    {
      key: "k",
      host: "https://w.example",
      flushAt: 1,
      send: async (b) => {
        sent.push(String(b));
        return { status: 200 } as never;
      },
    },
    {
      sdkName: "t",
      parser: (() => []) as never,
      platform: "javascript",
      scopes: () => [],
      crumbs: () => ({ addBreadcrumb() {} }) as never,
      send: async () => ({ status: 200 }) as never,
      ignore,
    },
  );
  return { c, sent };
}
const ev = (value: string, frames: { filename: string }[] = []) => ({
  exception: { values: [{ type: "Error", value, stacktrace: { frames } }] },
});
const drops = (ignore: RegExp[], value: string, frames?: { filename: string }[]) =>
  messagesDropped(ignore, ev(value, frames));
function messagesDropped(ignore: RegExp[], e: ReturnType<typeof ev>): boolean {
  const { c } = client(ignore);
  c.process(e as never, {});
  return (c.transport as unknown as { dropped: Record<string, number> }).dropped.ignored === 1;
}

test("extension messaging errors on a site's page are dropped when no web page frame is involved", () => {
  const site = extensionNoise("https:");
  expect(site).toBe(EXTENSION_NOISE);
  // Safari web extension (DuckDuckGo iOS), no frames at all
  expect(drops(site, "Invalid call to runtime.sendMessage(). Tab not found.")).toBe(true);
  expect(drops(site, "Extension context invalidated.")).toBe(true);
  expect(
    drops(site, "Could not establish connection. Receiving end does not exist.", [
      { filename: "chrome-extension://abc/content.js" },
    ]),
  ).toBe(true);
  // a web page script on the stack: kept (could be ours)
  expect(
    drops(site, "Invalid call to runtime.sendMessage(). Tab not found.", [
      { filename: "https://app.example/assets/app.js" },
    ]),
  ).toBe(false);
  // other errors kept
  expect(drops(site, "Tab not found")).toBe(false);
});

test("an extension's own pages keep reporting extension messaging errors", () => {
  expect(extensionNoise("chrome-extension:")).toEqual([]);
  expect(extensionNoise("safari-web-extension:")).toEqual([]);
  expect(drops(extensionNoise("chrome-extension:"), "Extension context invalidated.")).toBe(false);
});

// Stacks as Chrome writes them for a script element that is given HTML as its code.
const parse = createStackParser(chrome);
const APPEND = "Failed to execute 'appendChild' on 'Node': Unexpected token '<'";
const APP = "https://app.example/assets/app.js";
const appendDropped = (stack: string[], value = APPEND, ignore = extensionNoise("https:")) =>
  drops(ignore, value, parse(["SyntaxError: Unexpected token '<'", ...stack].join("\n")) as { filename: string }[]);
const INJECTED = ["    at Ze (<anonymous>:1:328)", "    at <anonymous>:1:394"];

test("an injected script that appends HTML as code is dropped when no frame has an origin", () => {
  expect(appendDropped(INJECTED)).toBe(true);
});

test("the same error is reported as soon as a frame could be ours", () => {
  expect(appendDropped([...INJECTED, `    at boot (${APP}:1:106)`])).toBe(false);
  // eval'd and `new Function` code of a page script keeps that script's address
  expect(
    appendDropped([
      `    at Ze (eval at run (${APP}:2:20), <anonymous>:1:86)`,
      `    at eval (eval at run (${APP}:2:20), <anonymous>:1:102)`,
    ]),
  ).toBe(false);
  // a desktop app's own pages are not http(s)
  expect(appendDropped(["    at boot (file:///opt/widget/app.js:1:106)"])).toBe(false);
  expect(appendDropped([])).toBe(false);
});

test("other errors from anonymous code, and extension pages, are still reported", () => {
  expect(appendDropped(INJECTED, "Unexpected token '<'")).toBe(false);
  expect(appendDropped(INJECTED, "Cannot read properties of undefined (reading 'id')")).toBe(false);
  expect(appendDropped(INJECTED, "Failed to execute 'appendChild' on 'Node': parameter 1 is not of type 'Node'.")).toBe(
    false,
  );
  expect(appendDropped(INJECTED, APPEND, extensionNoise("chrome-extension:"))).toBe(false);
});
