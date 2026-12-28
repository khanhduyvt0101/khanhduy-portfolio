// Contract of the support chat module: the desk JWT (HS256 claims the desk requires), the API route (config, cookies
// that keep an anonymous conversation, sign-out reset, CORS) and the app chat page. No network.
import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serializeTouch } from "../attribution/src/index.ts";
import { chatCookieName, SUPPORT_CHAT_PATH } from "./src/contract.ts";
import { EARLY_FILE, earlyFile, earlyOptions, earlyScript, earlyTag, nonceAttr, paintEarly } from "./src/early.ts";
import { insetOffset, MIN_INSET } from "./src/launcher.ts";
import { preChatEmailForLanguage, showWhenReady } from "./src/loader.ts";
import { anchorFrame, isFullscreen } from "./src/panel.ts";
import { chatCookieDomain, type SupportChatOptions, supportChatResponse } from "./src/server.ts";
import { chatClaims, cleanAttributes, signChatToken, verifyChatToken } from "./src/token.ts";
import { supportChatEarly } from "./src/vite.ts";

const SECRET = "test-secret-0123456789";
const INBOX = "691d1ee0-3b56-4cbc-b1e4-1e9781a944a1";
const NOW = Date.UTC(2026, 11, 10, 12);
const user = { id: "u_1", email: "ana@example.org", name: "Ana María López" };

test("pre-chat email copy uses only the configured language and otherwise leaves inbox defaults", () => {
  const preChatEmailByLanguage = {
    "en-US": { note: "[Privacy](https://example.com/privacy)" },
    "vi-VN": { note: "[Quyền riêng tư](https://example.com/vi/privacy)" },
  };
  const options = { preChatEmailByLanguage };
  expect(preChatEmailForLanguage(options, "en-US")).toEqual(preChatEmailByLanguage["en-US"]);
  expect(preChatEmailForLanguage(options, "vi-VN")).toEqual(preChatEmailByLanguage["vi-VN"]);
  for (const language of ["fr-FR", "constructor", undefined]) {
    expect(preChatEmailForLanguage(options, language)).toBeUndefined();
  }
  expect(preChatEmailForLanguage({}, "en-US")).toBeUndefined();
});

const options = (over: Partial<SupportChatOptions> = {}): SupportChatOptions => ({
  url: "https://support.example.com/",
  inboxId: INBOX,
  secret: SECRET,
  environment: "production",
  ownDomain: "example.com",
  user: () => user,
  attributes: () => ({ plan: "pro" }),
  now: () => NOW,
  ...over,
});
const get = (path: string, headers: Record<string, string> = {}, host = "https://api.example.com") =>
  new Request(`${host}${path}`, { headers });

test("token: HS256 signature any JWT library verifies, required claims present", async () => {
  const claims = chatClaims(user, { plan: "pro", seats: 3, beta: true }, NOW, 3600);
  expect(claims).toEqual({
    external_user_id: "u_1",
    email: "ana@example.org",
    first_name: "Ana",
    last_name: "María López",
    exp: NOW / 1000 + 3600,
    contact_custom_attributes: { plan: "pro", seats: 3, beta: true },
  });
  const token = await signChatToken(SECRET, claims);
  const [h, p, s] = token.split(".");
  expect(JSON.parse(Buffer.from(h as string, "base64url").toString())).toEqual({ alg: "HS256", typ: "JWT" });
  expect(createHmac("sha256", SECRET).update(`${h}.${p}`).digest("base64url")).toBe(s as string);
  expect(await verifyChatToken(SECRET, token, NOW)).toEqual(claims);
  expect(await verifyChatToken("other", token, NOW)).toBeNull();
  expect(await verifyChatToken(SECRET, token, NOW + 3601_000)).toBeNull();
});

test("token: first name falls back to the e-mail; attributes keep short scalars under snake_case keys only", () => {
  expect(chatClaims({ id: "x", email: "bob@x.io" }, undefined, NOW).first_name).toBe("bob");
  expect(chatClaims({ id: "x", email: "bob@x.io" }, undefined, NOW).contact_custom_attributes).toBeUndefined();
  const out = cleanAttributes({
    plan: "pro",
    "Bad Key": "x",
    empty: " ",
    nan: Number.NaN,
    nothing: null,
    long: "a".repeat(500),
    obj: {} as unknown as string,
  });
  expect(out).toEqual({ plan: "pro", long: "a".repeat(200) });
});

test("route: signed-in user gets a JWT with plan and first touch", async () => {
  const touch = serializeTouch({ channel: "youtube", medium: "social", campaign: "launch", at: 1 });
  const res = (await supportChatResponse(
    get(SUPPORT_CHAT_PATH, { cookie: `first_touch=${touch}` }),
    options({ attributes: () => ({ plan: "pro", release: "2026.12.10" }) }),
  )) as Response;
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const body = await res.json();
  expect(body.config).toMatchObject({
    baseURL: "https://support.example.com",
    inboxID: INBOX,
    cookieDomain: ".example.com",
  });
  const claims = await verifyChatToken(SECRET, body.config.userJWT, NOW);
  expect(claims?.external_user_id).toBe("u_1");
  expect(claims?.contact_custom_attributes).toMatchObject({
    plan: "pro",
    release: "2026.12.10",
    platform: "web",
    first_touch_channel: "youtube",
    first_touch_campaign: "launch",
  });
  expect(res.headers.getSetCookie().some((c) => c.startsWith(`kit-chat-identified-${INBOX}=1; HttpOnly`))).toBe(true);
});

test("route: anonymous visitor gets no JWT and their desk cookies come back for 400 days on the own domain", async () => {
  const res = (await supportChatResponse(
    get(SUPPORT_CHAT_PATH, {
      cookie: `${chatCookieName("visitor", INBOX)}=vis.tok-123456; ${chatCookieName("session", INBOX)}=vis.tok-123456; other=1`,
    }),
    options({ user: () => null }),
  )) as Response;
  const body = await res.json();
  expect(body.config.userJWT).toBeNull();
  const cookies = res.headers.getSetCookie();
  expect(cookies).toEqual([
    `${chatCookieName("session", INBOX)}=vis.tok-123456; Path=/; Max-Age=34560000; SameSite=Lax; Domain=.example.com; Secure`,
    `${chatCookieName("visitor", INBOX)}=vis.tok-123456; Path=/; Max-Age=34560000; SameSite=Lax; Domain=.example.com; Secure`,
  ]);
});

test("route: after sign-out the previous user's desk session is dropped once, a later anonymous one is kept", async () => {
  const marker = `kit-chat-identified-${INBOX}=1`;
  const session = `${chatCookieName("session", INBOX)}=user.sess-123456`;
  const res = (await supportChatResponse(
    get(SUPPORT_CHAT_PATH, { cookie: `${session}; ${marker}` }),
    options({ user: () => null }),
  )) as Response;
  expect(await res.json()).toMatchObject({ reset: true });
  const cookies = res.headers.getSetCookie();
  expect(cookies.filter((c) => c.includes("Max-Age=0")).length).toBe(3);
  const later = (await supportChatResponse(
    get(SUPPORT_CHAT_PATH, { cookie: `${chatCookieName("session", INBOX)}=anon.sess-123456` }),
    options({ user: () => null }),
  )) as Response;
  expect((await later.json()).reset).toBeUndefined();
  expect(later.headers.getSetCookie()[0]).toContain("anon.sess-123456; Path=/; Max-Age=34560000");
});

test("route: off outside production or without desk config; unknown paths are not ours", async () => {
  for (const o of [
    options({ environment: "development" }),
    options({ url: "none" }),
    options({ inboxId: undefined }),
  ]) {
    const res = (await supportChatResponse(get(SUPPORT_CHAT_PATH), o)) as Response;
    expect(await res.json()).toEqual({ config: null });
    expect(res.headers.getSetCookie()).toEqual([]);
  }
  expect(await supportChatResponse(get("/api/other"), options())).toBeNull();
  expect(
    (
      await supportChatResponse(
        new Request(`https://api.example.com${SUPPORT_CHAT_PATH}`, { method: "POST" }),
        options(),
      )
    )?.status,
  ).toBe(405);
});

test("route: no secret = anonymous chat for everyone, reported once", async () => {
  const errors: string[] = [];
  const o = options({ secret: undefined, onError: (_e, c) => errors.push(c.code) });
  const res = (await supportChatResponse(get(SUPPORT_CHAT_PATH), o)) as Response;
  expect((await res.json()).config.userJWT).toBeNull();
  await supportChatResponse(get(SUPPORT_CHAT_PATH), o);
  expect(errors).toEqual(["not_configured"]);
});

test("route: CORS with credentials only for the product's own origins", async () => {
  const own = (await supportChatResponse(
    get(SUPPORT_CHAT_PATH, { origin: "https://www.example.com" }),
    options(),
  )) as Response;
  expect(own.headers.get("access-control-allow-origin")).toBe("https://www.example.com");
  expect(own.headers.get("access-control-allow-credentials")).toBe("true");
  const evil = (await supportChatResponse(
    get(SUPPORT_CHAT_PATH, { origin: "https://example.com.evil.io" }),
    options(),
  )) as Response;
  expect(evil.headers.get("access-control-allow-origin")).toBeNull();
});

test("cookie domain: own domain and subdomains only, never on localhost", () => {
  expect(chatCookieDomain("https://app.example.com/x", "example.com")).toBe(".example.com");
  expect(chatCookieDomain("https://example.com/x", "example.com")).toBe(".example.com");
  expect(chatCookieDomain("https://other.io/x", "example.com")).toBeUndefined();
  expect(chatCookieDomain("http://localhost:8787/x", "example.com")).toBeUndefined();
});

test("open: show() is repeated until the desk's frame exists (first open loads the script on the click)", async () => {
  // the desk's widget ignores show() until it has fetched its settings and built its frame
  let frameAfter = 3;
  let shows = 0;
  let visible = false;
  const widget = {
    show() {
      shows++;
      if (--frameAfter < 0) visible = true;
    },
    isVisible: () => visible,
  };
  expect(await showWhenReady(widget, () => false, { delayMs: 1 })).toBe(true);
  expect(shows).toBe(4);
  // never ready: gives up after `tries`, reports not shown; a widget without isVisible is trusted after one call
  const never = { show() {}, isVisible: () => false };
  expect(await showWhenReady(never, () => false, { tries: 5, delayMs: 1 })).toBe(false);
  let once = 0;
  expect(await showWhenReady({ show: () => void once++ })).toBe(true);
  expect(once).toBe(1);
});

test("panel: the desk's frame goes right above the launcher on its side; a second pass writes nothing", () => {
  const g = globalThis as unknown as { window?: unknown };
  const had = g.window;
  g.window = { innerWidth: 1280, innerHeight: 800 };
  try {
    const writes: string[] = [];
    const style: Record<string, string> = { width: "400px", right: "20px", bottom: "100px", height: "min(700px, 1px)" };
    const frame = {
      style: new Proxy(style, {
        set(t, k, v) {
          writes.push(String(k));
          t[k as string] = v;
          return true;
        },
      }),
      getBoundingClientRect: () => ({ width: 400, height: 680 }),
    } as unknown as HTMLElement;
    anchorFrame(frame, { corner: "bottom-left", x: 16, bottom: 76 });
    expect(style["left"]).toBe("16px");
    expect(style["right"]).toBe("auto");
    expect(style["bottom"]).toBe("76px");
    expect(style["height"]).toBe("min(700px, calc(100dvh - 92px))");
    expect(writes.length).toBeGreaterThan(0);
    writes.length = 0;
    anchorFrame(frame, { corner: "bottom-left", x: 16, bottom: 76 });
    expect(writes).toEqual([]);
    expect(isFullscreen(frame)).toBe(false);
    const phone = { style: { width: "100vw" }, getBoundingClientRect: () => ({ width: 390, height: 844 }) };
    expect(isFullscreen(phone as unknown as HTMLElement)).toBe(true);
  } finally {
    g.window = had;
  }
});

test("decoupled: the React component and the lazy mount never bundle the loader; the stub loads the hosted SDK", () => {
  // The UI (launcher, placement, panel, desk loading) ships as the desk's hosted SDK (/sdk/v1/chat.js), fetched after
  // load + idle: a value import of the loader here would bundle it into products again (and need product releases).
  for (const file of ["react.tsx", "lazy.ts"]) {
    const src = readFileSync(join(import.meta.dir, "src", file), "utf8");
    const staticImports = [...src.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^;]*?from\s+["']\.\/loader\.ts["']/gm)];
    expect(staticImports.map((m) => m[0].trim())).toEqual([]);
  }
  const lazy = readFileSync(join(import.meta.dir, "src", "lazy.ts"), "utf8");
  expect(lazy).not.toContain('import("./loader.ts")');
  expect(lazy).toContain('"/sdk/v1/chat.js"');
});

test("launcher: room for the badges' overhang at every offset, plus the device's safe area", () => {
  expect(insetOffset(undefined, { x: 0, b: 0 })).toEqual({ x: 16, y: 16 });
  // a product offset closer to the edge than the badges overhang (7 px) is raised to MIN_INSET
  expect(insetOffset({ x: 0, y: 4 }, { x: 0, b: 0 })).toEqual({ x: MIN_INSET, y: MIN_INSET });
  expect(MIN_INSET).toBeGreaterThanOrEqual(8);
  // notch / home indicator: the safe area comes on top
  expect(insetOffset({ x: 20, y: 24 }, { x: 44, b: 34 })).toEqual({ x: 64, y: 58 });
});

test("panel: no style attributes in markup (a strict style-src CSP drops them); styles go through CSSOM", async () => {
  const src = await Bun.file(new URL("./src/panel.ts", import.meta.url)).text();
  expect(src.match(/ style=\\?"/g) ?? []).toEqual([]);
  expect(src).toContain("export function cssom(");
});

test("first paint: the early launcher script is self-contained, CSP-safe and the same in a minified bundle", async () => {
  // inlined into server-rendered HTML as `(<paintEarly source>)(options, holder)`: must parse on its own, reference no
  // module binding or bundler helper, and set styles via CSSOM only (style attributes in markup fall to a strict CSP)
  const opts = earlyOptions({ corner: "bottom-left", hideOn: ["/checkout", /^\/editor/i], label: "Chat </script>" });
  expect(opts).toEqual({
    corner: "bottom-left",
    label: "Chat </script>",
    hide: ["/checkout", { r: "^\\/editor", f: "i" }],
  });
  const js = earlyScript(opts);
  expect(js).not.toContain("</script");
  expect(() => new Function(js)).not.toThrow();
  const src = paintEarly.toString();
  expect(src).not.toMatch(/style="|__name|import\(|require\(/);
  expect(earlyOptions(false)).toEqual({ off: true });
  // the bundlers products use keep it self-contained when minified: no free identifiers beyond browser globals
  const out = await Bun.build({
    entrypoints: [join(import.meta.dir, "src", "early.ts")],
    target: "browser",
    minify: true,
    format: "esm",
  });
  expect(out.success).toBe(true);
  const text = await (out.outputs[0] as Blob).text();
  const name = /([\w$]+) as paintEarly\b/.exec(text)?.[1];
  expect(name).toBeTruthy();
  const minified = new Function(`${text.replace(/export\s*\{[^}]*\};?\s*$/, "")}; return ${name};`)() as () => unknown;
  // runs without a DOM: no throw, nothing painted (no document)
  const g = globalThis as Record<string, unknown>;
  const had = g.document;
  g.document = { getElementById: () => null, body: null };
  try {
    expect(new Function(`return (${String(minified)})({}, null)`)()).toBe(null);
  } finally {
    g.document = had;
  }
});

test("first paint: the early script carries the page's CSP nonce when given (nonce-only script-src)", async () => {
  expect(nonceAttr(undefined)).toBe("");
  expect(nonceAttr("")).toBe("");
  expect(nonceAttr("aB+/9=")).toBe(' nonce="aB+/9="');
  expect(nonceAttr('x"><script>')).toBe(' nonce="x&quot;>&lt;script>"');
  const src = await Bun.file(new URL("./src/react.tsx", import.meta.url)).text();
  expect(src).toContain("`<script${nonceAttr(nonce)}>");
});

test("first paint on a static strict-CSP site: a same-origin early file + tag, no inline code", () => {
  // the file parses on its own and refers to nothing but browser globals
  const file = earlyFile();
  expect(() => new Function(file)).not.toThrow();
  expect(file).not.toMatch(/style="|__name|import\(|require\(/);
  // the tag: src + escaped options only (no inline code, so script-src 'self' is enough)
  const tag = earlyTag({ label: 'Chat "quoted" </script>', hide: ["/checkout"] });
  expect(tag).toBe(
    `<script src="/${EARLY_FILE}" data-options="{&quot;label&quot;:&quot;Chat \\&quot;quoted\\&quot; &lt;/script>&quot;,&quot;hide&quot;:[&quot;/checkout&quot;]}"></script>`,
  );
  // runs in <head> before <body> exists: waits for <body> (MutationObserver), then paints there with its options
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g.document, MutationObserver: g.MutationObserver };
  const painted: unknown[] = [];
  let observer: (() => void) | null = null;
  const doc: Record<string, unknown> = {
    body: null,
    documentElement: {},
    currentScript: { getAttribute: (n: string) => (n === "data-options" ? '{"label":"Hi"}' : null) },
    getElementById: (id: string) => {
      painted.push(id);
      return { id };
    },
    addEventListener: () => {},
  };
  g.document = doc;
  g.MutationObserver = class {
    constructor(cb: () => void) {
      observer = cb;
    }
    observe() {}
    disconnect() {
      observer = null;
    }
  };
  try {
    new Function(file)();
    expect(painted).toEqual([]);
    expect(observer).not.toBe(null);
    doc.body = {};
    (observer as unknown as () => void)();
    expect(painted).toEqual(["kit-support-chat-launcher"]);
    expect(observer).toBe(null);
  } finally {
    g.document = saved.document;
    g.MutationObserver = saved.MutationObserver;
  }
});

test("first paint on a static strict-CSP site: the Vite plugin emits the file and puts the tag in <head>", () => {
  const files: { fileName: string; source: string }[] = [];
  const plugin = supportChatEarly({ label: "Hi" });
  expect(plugin.apply).toBe("build");
  plugin.generateBundle.call({ emitFile: (f) => (files.push(f), f.fileName) });
  expect(files.map((f) => f.fileName)).toEqual([EARLY_FILE]);
  expect(files[0]?.source).toBe(earlyFile());
  const html = plugin.transformIndexHtml.handler(
    '<html><head><link rel="stylesheet" href="/a.css"></head><body></body></html>',
  );
  expect(html).toBe(
    `<html><head><link rel="stylesheet" href="/a.css">${earlyTag({ label: "Hi" })}</head><body></body></html>`,
  );
  const off = supportChatEarly({ enabled: false });
  const none: unknown[] = [];
  off.generateBundle.call({ emitFile: (f) => (none.push(f), "") });
  expect(none).toEqual([]);
  expect(off.transformIndexHtml.handler("<head></head>")).toBe("<head></head>");
});

test('first paint on a static strict-CSP site: <SupportChat early="external"> renders no inline script', async () => {
  const src = await Bun.file(new URL("./src/react.tsx", import.meta.url)).text();
  expect(src).toContain('on && early === "inline"');
});
