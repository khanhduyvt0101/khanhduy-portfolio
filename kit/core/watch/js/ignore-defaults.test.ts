import { expect, test } from "bun:test";
import { Client, DEFAULT_IGNORE, EXTENSION_NOISE, extensionNoise } from "./src/core/client.ts";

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
