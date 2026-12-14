import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { place } from "./src/launcher.ts";

/**
 * Placement rules (decided 2026-12-13): only fixed/sticky blockers move the launcher (up first, the other corner only
 * when moving up fails); ordinary content in normal flow under the corner never moves it or switches its corner.
 * A tiny fake page (no browser): boxes with a CSS position, hit-tested in paint order.
 */
const W = 1280;
const H = 800;
interface Fake {
  id: string;
  position: string;
  box: { left: number; top: number; right: number; bottom: number };
  parentElement: Fake | null;
}
const body = { id: "body", position: "static", box: { left: 0, top: 0, right: W, bottom: H }, parentElement: null };
const html = { ...body, id: "html" };
let page: Fake[] = [];
const el = (id: string, position: string, left: number, top: number, right: number, bottom: number): Fake => ({
  id,
  position,
  box: { left, top, right, bottom },
  parentElement: body as Fake,
});
const rect = (b: Fake["box"]) => ({ ...b, width: b.right - b.left, height: b.bottom - b.top });
const saved: Record<string, unknown> = {};
beforeAll(() => {
  const g = globalThis as Record<string, unknown>;
  for (const k of ["window", "document", "getComputedStyle"]) saved[k] = g[k];
  g.window = { innerWidth: W, innerHeight: H, matchMedia: () => ({ matches: false }) };
  g.document = {
    body,
    documentElement: html,
    // topmost first: later entries paint above earlier ones
    elementsFromPoint: (x: number, y: number) => [
      ...page
        .filter((e) => x >= e.box.left && x <= e.box.right && y >= e.box.top && y <= e.box.bottom)
        .reverse()
        .map((e) => ({ ...e, getBoundingClientRect: () => rect(e.box) })),
      body,
      html,
    ],
  };
  g.getComputedStyle = (e: Fake) => ({ position: e.position });
});
afterAll(() => {
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of Object.entries(saved)) g[k] = v;
});
const at = (o: Parameters<typeof place>[0] = {}) => place(o, () => false);

describe("launcher placement", () => {
  test("text, links and cards under the corner: stays in the product's corner at its offset", () => {
    page = [
      el("card", "static", 900, 500, W, H),
      el("text", "static", 0, 600, W, H),
      el("link", "static", W - 80, H - 80, W, H),
    ];
    expect(at()).toEqual({ mode: "button", corner: "bottom-right", x: 16, y: 16 });
    expect(at({ corner: "bottom-left", offset: { x: 24, y: 20 } })).toEqual({
      mode: "button",
      corner: "bottom-left",
      x: 24,
      y: 20,
    });
  });

  test("a pinned bottom bar: moves up above it, same corner", () => {
    page = [el("text", "static", 0, 0, W, H), el("bar", "fixed", 0, H - 72, W, H)];
    expect(at()).toEqual({ mode: "button", corner: "bottom-right", x: 16, y: 72 + 8 });
  });

  test("a pinned block too tall to move above in its corner only: the other corner", () => {
    page = [el("widget", "fixed", W - 200, H - 360, W, H)];
    expect(at()).toEqual({ mode: "button", corner: "bottom-left", x: 16, y: 16 });
  });

  test("pinned blockers in both corners that cannot be cleared: stays in the product's corner", () => {
    page = [el("left", "sticky", 0, H - 360, 200, H), el("right", "fixed", W - 200, H - 360, W, H)];
    expect(at()).toEqual({ mode: "button", corner: "bottom-right", x: 16, y: 16 });
  });

  test("a full-screen fixed app shell counts as content, not as a blocker", () => {
    page = [el("shell", "fixed", 0, 0, W, H)];
    expect(at()).toEqual({ mode: "button", corner: "bottom-right", x: 16, y: 16 });
  });
});
