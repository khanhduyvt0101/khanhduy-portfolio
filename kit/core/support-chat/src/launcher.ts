/**
 * The chat launcher: a small fixed button (48 px desktop, 44 px phone) that must never cover the site. The desk's
 * own bubble is always hidden; this one is placed by `place()`:
 *
 * 1. Start in the product's corner with its offset.
 * 2. Probe a grid of points over the button's box (`elementsFromPoint`, `caretPositionFromPoint`) and the boxes of
 *    visible interactive and media elements that intersect it: anything fixed or
 *    sticky (cookie banner, bottom nav, CTA bar, toast, another widget), anything interactive, any text or media
 *    under it is a collision.
 * 3. A fixed/sticky blocker: move above it (up to 40 % of the viewport), else try the other bottom corner, else stay
 *    in the product's corner. Content under it (text, links) prefers the other corner but never collapses the button:
 *    the full round button is the default everywhere (desktop, phone, website, web app; owner 2026-12-11).
 * 4. A small "x" badge on the button's top-left corner (shown on hover/focus with a mouse, always on touch screens)
 *    collapses it to a slim edge tab at the right edge; a tap on the tab brings the button back (it does not open the
 *    chat). The visitor's choice is kept per site (localStorage). Hidden while the on-screen keyboard is open and on
 *    the product's listed routes. `launcher: false` in the options = no button while the chat is closed (the
 *    product's own Help button opens the chat).
 *
 * Zero impact on the page: nothing runs before the page has loaded (the loader mounts after `load` + idle), the
 * placement reads the layout only in idle callbacks, at most one probe position per idle slice, debounced (>= 300 ms
 * after the last layout change: mutations, resizes, scroll end), never inside the page's animation frames, and
 * style-only mutations (JS animations) are ignored. The button is `contain`ed (layout, style: never paint, the unread
 * badge overhangs it) and follows prefers-reduced-motion.
 * Colour: the product's brand colour read from the page's CSS variables (`--primary` etc., so light/dark themes
 * follow), else `color`; the icon is white or black, whichever contrasts more. A brand colour that does not stand out
 * from the page behind the button (< 3:1, e.g. a dark brand on a dark site) gives way to the site's accent or
 * `--primary-foreground`, else the button gets a light (or dark) ring.
 *
 * First paint: the product's stub already drew the button (`early.ts`) from what this file stored last time
 * (`EARLY_KEY`: colours and spot); `createLauncher` takes that button's place in the same frame.
 *
 * While the chat is open the button stays where it was (an edge tab becomes the full button) and turns into a close
 * button: the chat icon rotates out, an X rotates in, `aria-expanded` is true and the label says "Close chat". The
 * chat panel sits above it (`anchor()`). When the panel fills the screen (phones) the button hides: the panel's own
 * header has the close button, and the X must not cover the panel's send and attach buttons.
 */
import { setPageCss } from "./css.ts";
import { EARLY_KEY, type EarlyState, LAUNCHER_ID } from "./early.ts";

export type Corner = "bottom-right" | "bottom-left";

export interface LauncherOptions {
  corner?: Corner;
  /** Distance from the corner in px (default 16 / 16). */
  offset?: { x?: number; y?: number };
  /** Fallback background colour when the page has none of `colorVars` (default: the page's text colour). */
  color?: string;
  /** CSS custom properties holding the site's brand colour, first defined wins (default `BRAND_VARS`); read at
   *  runtime, re-read when the theme changes (prefers-color-scheme, a class/data attribute on <html>/<body>). */
  colorVars?: string[];
  /** Accessible name and tooltip (default "Chat with us"). */
  label?: string;
  /** Accessible name and tooltip while the chat is open (default "Close chat"). */
  closeLabel?: string;
  /** Accessible name of the "x" badge that collapses the button to the edge tab (default "Hide chat button"). */
  hideLabel?: string;
  /** Accessible name of the collapsed edge tab (default "Show chat button"). */
  showLabel?: string;
  /** Paths (prefix strings or regular expressions) where the launcher never shows: checkout, editors, full screen. */
  hideOn?: (string | RegExp)[];
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const INTERACTIVE =
  "a[href],button,input,select,textarea,summary,label,[role=button],[role=link],[role=tab],[contenteditable=''],[contenteditable=true],[tabindex]:not([tabindex='-1'])";
const MEDIA = "img,video,canvas,svg,iframe,picture,object,embed";
const GAP = 8;
const EDGE_TAB = 12;
/** The unread count (18 px + 2 px ring, 5 px out) and the "x" badge overhang the button's top corners by 7 px: the
 *  button keeps at least this much room to the viewport edges so neither badge is ever cut off (owner 2026-12-11). */
export const MIN_INSET = 10;

/** The product's offset with room for the badges, plus the device's safe area (notch side, home indicator). */
export function insetOffset(
  offset: { x?: number; y?: number } | undefined,
  safe: { x: number; b: number },
): { x: number; y: number } {
  return {
    x: Math.max(offset?.x ?? 16, MIN_INSET) + safe.x,
    y: Math.max(offset?.y ?? 16, MIN_INSET) + safe.b,
  };
}

/** The safe-area insets in px (0 where env() is unsupported or the page is not viewport-fit=cover). CSSOM writes
 *  only: a strict CSP's style-src does not govern them. */
function safeArea(): { x: number; b: number } {
  const p = document.createElement("div");
  Object.assign(p.style, {
    position: "fixed",
    visibility: "hidden",
    pointerEvents: "none",
    paddingLeft: "env(safe-area-inset-left, 0px)",
    paddingRight: "env(safe-area-inset-right, 0px)",
    paddingBottom: "env(safe-area-inset-bottom, 0px)",
  } satisfies Partial<CSSStyleDeclaration>);
  document.body.appendChild(p);
  const s = getComputedStyle(p);
  const px = (v: string) => Math.max(0, Number.parseFloat(v) || 0);
  const v = { x: Math.max(px(s.paddingLeft), px(s.paddingRight)), b: px(s.paddingBottom) };
  p.remove();
  return v;
}

const isPhone = () => window.matchMedia("(max-width: 640px)").matches;
export const launcherSize = () => (isPhone() ? 44 : 48);

/**
 * Nearest ancestor (or self) that is fixed or sticky and smaller than half the viewport, or null. A bigger one is
 * the app's own full-screen layout (a fixed root, a sticky full-height pane): what counts there is its content.
 */
function pinnedAncestor(el: Element | null): Element | null {
  const half = (window.innerWidth * window.innerHeight) / 2;
  for (let e = el; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
    const p = getComputedStyle(e).position;
    if (p !== "fixed" && p !== "sticky") continue;
    const r = e.getBoundingClientRect();
    if (r.width * r.height < half) return e;
  }
  return null;
}

/**
 * Media the launcher must not cover: images, video, canvas, ... but not a page-sized backdrop (a dotted or gradient
 * background drawn as an SVG/canvas behind the whole hero), which would otherwise count as "covered" everywhere.
 */
function isMedia(el: Element): boolean {
  if (!el.matches(MEDIA)) return false;
  const r = el.getBoundingClientRect();
  return r.width * r.height < (window.innerWidth * window.innerHeight) / 2;
}

/** True when a text glyph (not just the empty part of a text block) is at the point. */
function textAt(x: number, y: number): boolean {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  let node: Node | null = null;
  let offset = 0;
  const pos = doc.caretPositionFromPoint?.(x, y);
  if (pos) {
    node = pos.offsetNode;
    offset = pos.offset;
  } else {
    const r = doc.caretRangeFromPoint?.(x, y);
    if (r) {
      node = r.startContainer;
      offset = r.startOffset;
    }
  }
  if (!node || node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) return false;
  const range = document.createRange();
  const len = node.textContent.length;
  for (const start of [Math.max(0, offset - 1), Math.min(offset, len - 1)]) {
    if (start < 0 || start >= len) continue;
    range.setStart(node, start);
    range.setEnd(node, start + 1);
    for (const rect of range.getClientRects()) {
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return true;
    }
  }
  return false;
}

export interface Collision {
  /** Fixed/sticky boxes under the launcher (move above them). */
  pinned: Box[];
  /** Anything else visible under it (interactive, text, media). */
  content: boolean;
}

/** What lies under `box` on the page, ignoring `self` (the launcher and the desk's own elements). */
export function collisions(box: Box, isOurs: (el: Element) => boolean): Collision {
  const steps = collisionSteps(box, isOurs);
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
  }
}

/** `collisions` in small steps (one row of probe points each), for idle-time placement. */
export function* collisionSteps(box: Box, isOurs: (el: Element) => boolean): Generator<void, Collision> {
  const pinned = new Map<Element, Box>();
  let content = false;
  const steps = 4;
  for (let i = 0; i <= steps; i++) {
    if (i > 0) yield;
    for (let j = 0; j <= steps; j++) {
      const x = Math.round(box.left + ((box.right - box.left) * i) / steps);
      const y = Math.round(box.top + ((box.bottom - box.top) * j) / steps);
      if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) continue;
      const stack = document.elementsFromPoint(x, y);
      for (const el of stack) {
        if (isOurs(el) || el === document.body || el === document.documentElement) continue;
        const pin = pinnedAncestor(el);
        if (pin) {
          if (!isOurs(pin)) pinned.set(pin, pin.getBoundingClientRect());
          break;
        }
        if (el.closest(INTERACTIVE) || isMedia(el)) content = true;
        break; // only the topmost page element counts ...
      }
      // ... except media under a see-through overlay (a demo video's frame or play controls): still covered.
      if (!content && stack.some((el) => !isOurs(el) && isMedia(el))) content = true;
      if (!content && textAt(x, y)) content = true;
    }
  }
  // Point probes miss the rounded ends of pill inputs and buttons (hit testing follows border-radius) and anything
  // between the grid points: any visible interactive or media box near the launcher (found by probing a ring around
  // it, never by walking the whole document) that intersects it counts too.
  if (!content) content = yield* boxesUnder(box, isOurs);
  return { pinned: [...pinned.values()], content };
}

const RING = 24;

function* boxesUnder(box: Box, isOurs: (el: Element) => boolean): Generator<void, boolean> {
  const near = new Set<Element>();
  const l = box.left - RING;
  const t = box.top - RING;
  const w = box.right - box.left + 2 * RING;
  const h = box.bottom - box.top + 2 * RING;
  for (let i = 0; i <= 4; i++) {
    yield;
    for (let j = 0; j <= 4; j++) {
      if (i > 0 && i < 4 && j > 0 && j < 4) continue; // the inside is probed already
      const x = Math.round(l + (w * i) / 4);
      const y = Math.round(t + (h * j) / 4);
      if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) continue;
      for (const el of document.elementsFromPoint(x, y)) {
        if (el === document.body || el === document.documentElement) break;
        const target = el.closest(INTERACTIVE) ?? (isMedia(el) ? el : null);
        if (target) near.add(target);
      }
    }
  }
  yield;
  for (const el of near) {
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0 && r.left < box.right && r.right > box.left && r.top < box.bottom)) continue;
    if (!(r.bottom > box.top) || isOurs(el) || pinnedAncestor(el)) continue;
    const s = getComputedStyle(el);
    if (s.visibility === "hidden" || s.display === "none" || Number(s.opacity) <= 0.05) continue;
    return true;
  }
  return false;
}

const boxAt = (corner: Corner, x: number, y: number, size: number): Box => {
  const top = window.innerHeight - y - size;
  const left = corner === "bottom-right" ? window.innerWidth - x - size : x;
  return { left, top, right: left + size, bottom: top + size };
};

export type Placement =
  | { mode: "button"; corner: Corner; x: number; y: number }
  | { mode: "tab"; corner: Corner; y: number }
  | { mode: "hidden" };

/** The visitor collapsed the button to the edge tab on this site (localStorage; storage blocked = not collapsed). */
export const COLLAPSED_KEY = "kit-support-chat:collapsed";
/** Where the visitor dragged the button on a touch screen (side + height), kept per site. */
export const SPOT_KEY = "kit-support-chat:spot";
const readSpot = (): { corner: Corner; y: number } | null => {
  try {
    const v = JSON.parse(window.localStorage.getItem(SPOT_KEY) || "null") as { corner?: unknown; y?: unknown } | null;
    if (v && (v.corner === "bottom-left" || v.corner === "bottom-right") && typeof v.y === "number")
      return { corner: v.corner, y: v.y };
  } catch {}
  return null;
};
const readCollapsed = (): boolean => {
  try {
    return window.localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
};
const writeCollapsed = (value: boolean) => {
  try {
    if (value) window.localStorage.setItem(COLLAPSED_KEY, "1");
    else window.localStorage.removeItem(COLLAPSED_KEY);
  } catch {
    // storage blocked: the choice lasts for this page only
  }
};

/**
 * Where the launcher goes, one probe position per step (`yield`), so the caller can spread the work over idle
 * slices and never block a frame. The return value is the placement.
 */
export function* placeSteps(o: LauncherOptions, isOurs: (el: Element) => boolean): Generator<void, Placement> {
  const size = launcherSize();
  const x0 = o.offset?.x ?? 16;
  const y0 = o.offset?.y ?? 16;
  const first: Corner = o.corner ?? "bottom-right";
  const corners: Corner[] = [first, first === "bottom-right" ? "bottom-left" : "bottom-right"];
  const maxY = window.innerHeight * 0.4;
  // Clear of pinned bars but with content under it: used when no corner is completely free (never collapsed).
  let overContent: Placement | null = null;
  for (const corner of corners) {
    let y = y0;
    for (let round = 0; round < 6 && y <= maxY; round++) {
      const hit = yield* collisionSteps(boxAt(corner, x0, y, size), isOurs);
      if (hit.pinned.length === 0 && !hit.content) return { mode: "button", corner, x: x0, y };
      yield;
      if (hit.pinned.length === 0) {
        overContent ??= { mode: "button", corner, x: x0, y };
        break;
      }
      const highest = Math.min(...hit.pinned.map((b) => b.top));
      y = window.innerHeight - highest + GAP;
    }
  }
  return overContent ?? { mode: "button", corner: first, x: x0, y: y0 };
}

/** Where the launcher goes now, all steps at once (tests, a forced re-place). Pure apart from reading the page. */
export function place(o: LauncherOptions, isOurs: (el: Element) => boolean): Placement {
  const steps = placeSteps(o, isOurs);
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
  }
}

export const routeHidden = (o: LauncherOptions, path: string): boolean =>
  (o.hideOn ?? []).some((p) =>
    typeof p === "string" ? path === p || path.startsWith(p.endsWith("/") ? p : `${p}/`) : p.test(path),
  );

/** Keyboard open on a touch device: the visual viewport lost a quarter of the layout height, or a field has focus. */
export function keyboardOpen(): boolean {
  const vv = window.visualViewport;
  if (vv && vv.height < window.innerHeight * 0.75) return true;
  const active = document.activeElement;
  return (
    isPhone() &&
    !!active &&
    active.matches("input:not([type=button]):not([type=checkbox]):not([type=radio]),textarea,[contenteditable],select")
  );
}

const CHAT_ICON =
  '<svg viewBox="0 0 24 24" width="55%" height="55%" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>';
const HIDE_ICON =
  '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M7 7l10 10M17 7L7 17"/></svg>';
const CLOSE_ICON =
  '<svg viewBox="0 0 24 24" width="50%" height="50%" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
/** Gap between the launcher and the chat panel above it. */
export const PANEL_GAP = 12;

/** Where the chat panel goes while open: its bottom edge and side, right above the launcher. */
export interface Anchor {
  corner: Corner;
  /** Distance of the panel from the screen side, px. */
  x: number;
  /** Distance of the panel's bottom edge from the screen bottom, px. */
  bottom: number;
}

export interface LauncherHandlers {
  /** Click: open when closed, close when open. */
  toggle: () => void;
  /** Pointer over, focus or touch: the user may click soon (warm the chat up). `press` = mouse button down. */
  intent?: (kind: "hover" | "press") => void;
}

export interface Launcher {
  element: HTMLButtonElement;
  update(): void;
  setUnread(count: number): void;
  /** Open: the button turns into the close button; `fullscreen`: the panel fills the screen, the button hides. */
  setOpen(open: boolean, fullscreen?: boolean): void;
  readonly open: boolean;
  /** Where the open chat panel goes (above the button), or null while closed or when the panel is full screen. */
  anchor(): Anchor | null;
  /** The chat frame's id, for `aria-controls`. */
  setControls(id: string | null): void;
  /** The launcher's current background colour (the brand colour), for the skeleton panel. */
  color(): string | undefined;
  destroy(): void;
}

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** CSS custom properties that hold a site's brand colour, first wins: a specific brand variable before the generic
 *  (often near-black) shadcn `--primary`. */
export const BRAND_VARS = [
  "--brand",
  "--color-brand",
  "--brand-color",
  "--primary",
  "--color-primary",
  "--accent-color",
];

/** sRGB (0-255) + alpha (0-1) of any CSS colour the browser knows (hex, rgb, hsl, oklch, named), or null. */
export function toRGB(css: string): [number, number, number, number] | null {
  if (!css || typeof CSS === "undefined" || !CSS.supports("color", css)) return null;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.fillStyle = css;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data as unknown as number[];
  return [r as number, g as number, b as number, (a as number) / 255];
}

/** The colour a custom property holds: plain colours, and bare channel lists (shadcn `222 47% 11%`, oklch channels). */
export function varColor(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  for (const c of [v, `hsl(${v})`, `oklch(${v})`, `rgb(${v})`]) {
    if (typeof CSS !== "undefined" && CSS.supports("color", c)) return c;
  }
  return null;
}

const luminance = ([r, g, b]: number[]) => {
  const ch = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(r as number) + 0.7152 * ch(g as number) + 0.0722 * ch(b as number);
};

/** WCAG contrast ratio of two sRGB colours. */
export const contrast = (a: number[], b: number[]): number => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
};

/** Icon colour on `bg`: white or black, whichever contrasts more (>= 4.5:1 for any mid or extreme colour). */
export const iconOn = (bg: number[]): "#ffffff" | "#000000" =>
  contrast(bg, [255, 255, 255]) >= contrast(bg, [0, 0, 0]) ? "#ffffff" : "#000000";

/** Colours the launcher falls back to when the brand colour does not stand out from the page behind it. */
export const CONTRAST_VARS = [
  "--primary-foreground",
  "--color-primary-foreground",
  "--accent",
  "--color-accent",
  "--accent-color",
  "--brand-foreground",
];
/** Minimum contrast of the launcher against the page behind it (WCAG non-text contrast). */
export const MIN_CONTRAST = 3;

/** The opaque page colour at a viewport point (skipping `isOurs` elements), else the page's own background. */
export function backgroundAt(x: number, y: number, isOurs: (el: Element) => boolean = () => false): number[] {
  const els = typeof document.elementsFromPoint === "function" ? document.elementsFromPoint(x, y) : [];
  for (const el of els) {
    if (isOurs(el)) continue;
    const c = toRGB(getComputedStyle(el).backgroundColor);
    if (c && c[3] >= 0.5) return c;
  }
  for (const el of [document.body, document.documentElement]) {
    const c = el ? toRGB(getComputedStyle(el).backgroundColor) : null;
    if (c && c[3] >= 0.5) return c;
  }
  // nothing painted: the browser's default canvas
  return [255, 255, 255];
}

/**
 * The launcher's colours now: the page's brand variable, else the product colour, else the text colour. With
 * `behind` (the page colour under the button): a brand colour under 3:1 against it falls back to the site's accent
 * or `--primary-foreground`, else keeps the brand colour with a contrasting `ring` (owner 2026-12-11: a dark button
 * on two products' dark pages was barely visible).
 */
export function brandColors(
  o: Pick<LauncherOptions, "color" | "colorVars">,
  behind?: number[],
): { bg: string; fg: string; ring?: string } {
  const page = document.body ?? document.documentElement;
  const style = getComputedStyle(page);
  let brand: { bg: string; rgb: number[] } | null = null;
  for (const name of o.colorVars ?? BRAND_VARS) {
    const c = varColor(style.getPropertyValue(name));
    const rgb = c ? toRGB(c) : null;
    if (c && rgb && rgb[3] >= 0.5) {
      brand = { bg: c, rgb };
      break;
    }
  }
  const fallback = !brand && o.color ? toRGB(o.color) : null;
  if (!brand && o.color && fallback) brand = { bg: o.color, rgb: fallback };
  if (!brand) brand = { bg: style.color || "CanvasText", rgb: toRGB(style.color) ?? [0, 0, 0, 1] };
  if (!behind || contrast(brand.rgb, behind) >= MIN_CONTRAST) return { bg: brand.bg, fg: iconOn(brand.rgb) };
  for (const name of CONTRAST_VARS) {
    const c = varColor(style.getPropertyValue(name));
    const rgb = c ? toRGB(c) : null;
    if (c && rgb && rgb[3] >= 0.5 && contrast(rgb, behind) >= MIN_CONTRAST) return { bg: c, fg: iconOn(rgb) };
  }
  const ring = contrast([255, 255, 255], behind) >= contrast([0, 0, 0], behind) ? "#ffffff" : "#000000";
  return { bg: brand.bg, fg: iconOn(brand.rgb), ring };
}

/** Merges `patch` into the stored first-paint state (`EARLY_KEY`) when it changes anything. */
export function saveEarly(patch: Partial<EarlyState>): void {
  try {
    const raw = window.localStorage.getItem(EARLY_KEY);
    const now = (raw ? JSON.parse(raw) : { v: 1 }) as EarlyState;
    const next: EarlyState = { ...now, ...patch, v: 1 };
    if (!patch.off) delete next.off;
    if (!("ring" in patch) && patch.bg) delete next.ring;
    const text = JSON.stringify(next);
    if (text !== raw) window.localStorage.setItem(EARLY_KEY, text);
  } catch {}
}

/** Runs `fn` in an idle slice (or soon after, where idle callbacks are missing). Returns a cancel function. */
export function idle(fn: (deadline: { timeRemaining(): number }) => void, timeout = 2000): () => void {
  const w = window as Window & {
    requestIdleCallback?: (cb: (d: { timeRemaining(): number }) => void, o?: { timeout: number }) => number;
    cancelIdleCallback?: (h: number) => void;
  };
  if (w.requestIdleCallback) {
    const h = w.requestIdleCallback(fn, { timeout });
    return () => w.cancelIdleCallback?.(h);
  }
  const t = setTimeout(() => fn({ timeRemaining: () => 8 }), Math.min(timeout, 200));
  return () => clearTimeout(t);
}

/** Layout changes settle this long before the launcher re-places (scroll end, a burst of mutations, resizes). */
export const SETTLE_MS = 300;
/** A page that never stops changing still shows its launcher (in the product's corner, unprobed) after this long. */
export const MAX_DEFER_MS = 3000;

let styled = false;
function addStyle() {
  if (styled) return;
  styled = true;
  setPageCss(
    "kit-support-chat-launcher-style",
    // No paint containment / overflow clipping: the unread badge sits over the button's corner (owner 2026-12-11).
    "#kit-support-chat-launcher{contain:layout style;overflow:visible;isolation:isolate;-webkit-tap-highlight-color:transparent}" +
      "#kit-support-chat-launcher:focus-visible{outline:2px solid var(--kit-sc-bg);outline-offset:3px}" +
      // The "x" badge (collapse to the edge tab): shown on hover/focus with a mouse, always on touch screens.
      "#kit-support-chat-hide{opacity:0;pointer-events:none;transition:opacity 120ms ease-out}" +
      "#kit-support-chat-launcher:hover+#kit-support-chat-hide,#kit-support-chat-launcher:focus-visible+#kit-support-chat-hide," +
      "#kit-support-chat-hide:hover,#kit-support-chat-hide:focus-visible{opacity:1;pointer-events:auto}" +
      // Touch screens have no badge: the button is dragged (to the trash to collapse it, else to a side).
      "@media (hover:none),(pointer:coarse){#kit-support-chat-hide{display:none!important}#kit-support-chat-launcher{touch-action:none}}" +
      "#kit-support-chat-trash{position:fixed;left:50%;bottom:calc(24px + env(safe-area-inset-bottom));z-index:2147483000;width:60px;height:60px;margin-left:-30px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:rgba(20,22,26,.72);color:#fff;transform:scale(.6);opacity:0;transition:transform 150ms ease-out,opacity 150ms ease-out;pointer-events:none}" +
      "#kit-support-chat-trash[data-on]{transform:scale(1);opacity:1}#kit-support-chat-trash[data-hot]{transform:scale(1.2);background:rgba(200,30,40,.85)}" +
      "#kit-support-chat-hide:focus-visible>span{outline:2px solid var(--kit-sc-bg);outline-offset:2px}" +
      "@media (prefers-reduced-motion:reduce){#kit-support-chat-launcher,#kit-support-chat-launcher>span,#kit-support-chat-hide,#kit-support-chat-trash{transition:none!important}}",
  );
}

/**
 * Creates and keeps placing the launcher. `handlers.toggle` runs on click. `closedHidden`: no button while the chat
 * is closed (`launcher: false`), only the close button while it is open. The first placement happens in the next
 * idle slice: the button shows once it knows where it covers nothing.
 */
export function createLauncher(
  o: LauncherOptions,
  handlers: LauncherHandlers,
  isDesk: (el: Element) => boolean,
  closedHidden = false,
): Launcher {
  // The button the product's stub painted at first paint (early.ts): replaced by this one in the same frame.
  const earlyEl = document.getElementById(LAUNCHER_ID);
  const early = earlyEl?.hasAttribute("data-early") ? earlyEl : null;
  const spot = readSpot();
  if (spot) o = { ...o, corner: spot.corner, offset: { ...o.offset, y: spot.y } };
  // Badges never off-screen: room for their overhang + the safe area (the stored spot is without the safe area).
  const safe = safeArea();
  o = { ...o, offset: insetOffset(o.offset, safe) };
  const label = o.label ?? "Chat with us";
  const closeLabel = o.closeLabel ?? "Close chat";
  const hideLabel = o.hideLabel ?? "Hide chat button";
  const showLabel = o.showLabel ?? "Show chat button";
  addStyle();
  const btn = document.createElement("button");
  btn.type = "button";
  btn.id = "kit-support-chat-launcher";
  btn.setAttribute("aria-label", label);
  btn.setAttribute("aria-expanded", "false");
  btn.title = label;
  btn.innerHTML = `<span data-icon="chat">${CHAT_ICON}</span><span data-icon="close">${CLOSE_ICON}</span><span data-badge hidden></span>`;
  const badge = btn.querySelector("[data-badge]") as HTMLSpanElement;
  const chatIcon = btn.querySelector('[data-icon="chat"]') as HTMLSpanElement;
  const closeIcon = btn.querySelector('[data-icon="close"]') as HTMLSpanElement;
  const motion = !reducedMotion();
  Object.assign(btn.style, {
    position: "fixed",
    zIndex: "2147483000",
    display: "none",
    alignItems: "center",
    justifyContent: "center",
    border: "0",
    padding: "0",
    margin: "0",
    borderRadius: "999px",
    background: "var(--kit-sc-bg, CanvasText)",
    color: "var(--kit-sc-fg, Canvas)",
    boxShadow: "var(--kit-sc-ring-shadow, 0 0 0 0 transparent), 0 2px 8px rgba(0,0,0,.18)",
    cursor: "pointer",
    overflow: "visible",
    contain: "layout style",
    isolation: "isolate",
    transition: motion ? "transform 150ms ease-out, opacity 150ms ease-out" : "none",
  } satisfies Partial<CSSStyleDeclaration>);
  for (const icon of [chatIcon, closeIcon]) {
    Object.assign(icon.style, {
      position: "absolute",
      inset: "0",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      pointerEvents: "none",
      transition: motion ? "transform 200ms ease-out, opacity 200ms ease-out" : "none",
    } satisfies Partial<CSSStyleDeclaration>);
  }
  // Unread count: an 18 px red circle over the top-right corner, white text, a 2 px ring in the launcher's contrast
  // colour so it reads on light and dark sites; 1-9, then "9+".
  Object.assign(badge.style, {
    position: "absolute",
    top: "-5px",
    right: "-5px",
    zIndex: "1",
    minWidth: "18px",
    height: "18px",
    boxSizing: "border-box",
    borderRadius: "9px",
    background: "#dc2626",
    color: "#fff",
    font: "700 11px/18px system-ui,sans-serif",
    textAlign: "center",
    padding: "0 4px",
    boxShadow: "0 0 0 2px var(--kit-sc-fg, #fff)",
    pointerEvents: "none",
  } satisfies Partial<CSSStyleDeclaration>);
  badge.setAttribute("role", "img");
  badge.id = "kit-support-chat-unread";
  // The collapsed edge tab expands back to the button (it does not open the chat); the button toggles the chat.
  btn.addEventListener("click", (event) => {
    if (dragged) {
      // the click a drag ends with
      dragged = false;
      event.preventDefault();
      return;
    }
    if (collapsed && !open) setCollapsed(false);
    else handlers.toggle();
  });

  // Touch screens (chat-head style): drag the button. Dropped on the trash at the bottom centre it collapses to the
  // edge tab (kept per site); dropped elsewhere it snaps to the nearer side at that height, then the usual placement
  // keeps it off the site's bars. Transform only while moving; a long press also shows the trash.
  let drag: { id: number; x: number; y: number; dx: number; dy: number; on: boolean } | null = null;
  let dragged = false;
  let pressTimer: ReturnType<typeof setTimeout> | undefined;
  let trash: HTMLDivElement | null = null;
  const TRASH_SVG =
    '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
  const trashHot = (x: number, y: number) => {
    const cx = window.innerWidth / 2;
    const cy = window.innerHeight - 54;
    return Math.hypot(x - cx, y - cy) < 70;
  };
  const startDrag = () => {
    if (!drag || drag.on) return;
    drag.on = true;
    if (!trash) {
      trash = document.createElement("div");
      trash.id = "kit-support-chat-trash";
      trash.setAttribute("aria-hidden", "true");
      trash.innerHTML = TRASH_SVG;
      document.body.appendChild(trash);
    }
    void trash.offsetWidth;
    trash.setAttribute("data-on", "");
    btn.style.transition = "none";
  };
  const endDrag = (drop: { x: number; y: number } | null) => {
    clearTimeout(pressTimer);
    const d = drag;
    drag = null;
    trash?.removeAttribute("data-on");
    trash?.removeAttribute("data-hot");
    if (!d?.on) return;
    dragged = true;
    setTimeout(() => (dragged = false), 400);
    const r = btn.getBoundingClientRect();
    btn.style.transform = "";
    btn.style.transition = "";
    if (!drop) return;
    if (trashHot(drop.x, drop.y)) {
      setCollapsed(true);
      return;
    }
    const corner: Corner = r.left + r.width / 2 < window.innerWidth / 2 ? "bottom-left" : "bottom-right";
    const size = launcherSize();
    const y = Math.round(
      Math.max(16 + safe.b, Math.min(window.innerHeight - r.bottom, window.innerHeight - size - 96)),
    );
    o = { ...o, corner, offset: { ...o.offset, y } };
    try {
      window.localStorage.setItem(SPOT_KEY, JSON.stringify({ corner, y: y - safe.b }));
    } catch {}
    placed = null;
    apply({ mode: "button", corner, x: x0(), y });
    schedule();
  };
  btn.addEventListener(
    "pointerdown",
    (e) => {
      if (e.pointerType === "mouse" || open || collapsed || drag) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0, dy: 0, on: false };
      pressTimer = setTimeout(startDrag, 450);
    },
    { passive: true },
  );
  btn.addEventListener(
    "pointermove",
    (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag.dx = e.clientX - drag.x;
      drag.dy = e.clientY - drag.y;
      if (!drag.on && Math.hypot(drag.dx, drag.dy) > 8) {
        clearTimeout(pressTimer);
        try {
          btn.setPointerCapture(e.pointerId);
        } catch {}
        startDrag();
      }
      if (!drag.on) return;
      btn.style.transform = `translate3d(${drag.dx}px,${drag.dy}px,0)`;
      hide.style.display = "none";
      if (trashHot(e.clientX, e.clientY)) trash?.setAttribute("data-hot", "");
      else trash?.removeAttribute("data-hot");
    },
    { passive: true },
  );
  btn.addEventListener("pointerup", (e) => drag?.id === e.pointerId && endDrag({ x: e.clientX, y: e.clientY }), {
    passive: true,
  });
  btn.addEventListener("pointercancel", () => endDrag(null), { passive: true });
  const hover = () => {
    if (!collapsed || open) handlers.intent?.("hover");
  };
  btn.addEventListener("pointerenter", hover, { passive: true });
  btn.addEventListener("focus", hover);
  btn.addEventListener("touchstart", hover, { passive: true });
  btn.addEventListener("mousedown", () => (!collapsed || open) && handlers.intent?.("press"), { passive: true });
  // The "x" badge on the button's top-left corner: a sibling button (a button cannot hold one), 28 px tap target on
  // touch screens and 22 px with a mouse around an 18 px dot.
  const hide = document.createElement("button");
  hide.type = "button";
  hide.id = "kit-support-chat-hide";
  hide.setAttribute("aria-label", hideLabel);
  hide.title = hideLabel;
  hide.innerHTML = `<span>${HIDE_ICON}</span>`;
  const coarse = window.matchMedia?.("(hover: none), (pointer: coarse)").matches ?? false;
  const hideBox = coarse ? 28 : 22;
  Object.assign(hide.style, {
    position: "fixed",
    zIndex: "2147483001",
    display: "none",
    width: `${hideBox}px`,
    height: `${hideBox}px`,
    padding: "0",
    margin: "0",
    border: "0",
    background: "transparent",
    alignItems: "center",
    justifyContent: "center",
    cursor: "pointer",
    contain: "layout style",
    overflow: "visible",
  } satisfies Partial<CSSStyleDeclaration>);
  Object.assign((hide.firstElementChild as HTMLSpanElement).style, {
    width: "18px",
    height: "18px",
    borderRadius: "999px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    background: "var(--kit-sc-fg, Canvas)",
    color: "var(--kit-sc-bg, CanvasText)",
    boxShadow: "0 1px 4px rgba(0,0,0,.25)",
  } satisfies Partial<CSSStyleDeclaration>);
  hide.addEventListener("click", (event) => {
    event.stopPropagation();
    setCollapsed(true);
    btn.focus();
  });
  document.body.appendChild(btn);
  // insertBefore, not `btn.after()`: products that type-check with Worker types see HTMLRewriter's Element.after.
  document.body.insertBefore(hide, btn.nextSibling);

  const isOurs = (el: Element) => el === btn || btn.contains(el) || el === hide || hide.contains(el) || isDesk(el);
  let collapsed = readCollapsed();
  let open = false;
  let fullscreen = false;
  /** Where the button stays while the chat is open (fixed when it opens, so it never jumps under the panel). */
  let openAt: { corner: Corner; y: number } | null = null;
  let lastShown: Placement = { mode: "hidden" };
  /** The last placement the probes computed (null before the first one). */
  let placed: Placement | null = null;
  let unread = 0;
  let lastPath = location.pathname;
  let destroyed = false;

  function recolor() {
    // the page under the button's spot (or its corner before the first placement)
    const size = launcherSize();
    const at = lastShown.mode === "hidden" ? { corner: o.corner ?? "bottom-right", y: y0() } : lastShown;
    const cx = at.corner === "bottom-left" ? x0() + size / 2 : window.innerWidth - x0() - size / 2;
    const cy = window.innerHeight - at.y - size / 2;
    const { bg, fg, ring } = brandColors(o, backgroundAt(cx, cy, isOurs));
    for (const el of [btn, hide]) {
      el.style.setProperty("--kit-sc-bg", bg);
      el.style.setProperty("--kit-sc-fg", fg);
    }
    if (ring) btn.style.setProperty("--kit-sc-ring-shadow", `0 0 0 2px ${ring}`);
    else btn.style.removeProperty("--kit-sc-ring-shadow");
    saveEarly({ bg, fg, ...(ring ? { ring } : {}), label });
  }

  function setCollapsed(value: boolean) {
    collapsed = value;
    writeCollapsed(value);
    if (lastShown.mode !== "hidden") apply(placed ?? lastShown);
  }

  function showIcon(asClose: boolean) {
    const out = motion ? "rotate(90deg) scale(.6)" : "none";
    const back = motion ? "rotate(-90deg) scale(.6)" : "none";
    chatIcon.style.opacity = asClose ? "0" : "1";
    chatIcon.style.transform = asClose ? out : "none";
    closeIcon.style.opacity = asClose ? "1" : "0";
    closeIcon.style.transform = asClose ? "none" : back;
    btn.setAttribute("aria-expanded", String(asClose));
    const name = asClose ? closeLabel : collapsed ? showLabel : label;
    btn.setAttribute("aria-label", name);
    btn.title = name;
    badge.hidden = asClose || unread <= 0;
  }
  showIcon(false);

  /** Writes only (no layout reads): safe anywhere. `p` = where the button goes; the visitor's collapse turns it into
   *  the edge tab at the right edge (at the button's height on that side). */
  function apply(p: Placement) {
    const size = launcherSize();
    hide.style.display = "none";
    // Nothing of ours over an open full-screen panel (phones): its header closes it.
    if (open && fullscreen) {
      btn.style.display = "none";
      btn.dataset["mode"] = "hidden";
      return;
    }
    if (p.mode === "hidden") {
      btn.style.display = "none";
      btn.dataset["mode"] = "hidden";
      lastShown = p;
      return;
    }
    btn.style.display = "flex";
    btn.style.height = `${size}px`;
    btn.style.left = btn.style.right = "";
    const tab = p.mode === "tab" || (collapsed && !open);
    const corner: Corner = tab && collapsed ? "bottom-right" : p.corner;
    const y = tab && collapsed && p.corner !== "bottom-right" ? (o.offset?.y ?? 16) : p.y;
    btn.style.bottom = `${y}px`;
    chatIcon.style.visibility = closeIcon.style.visibility = tab ? "hidden" : "";
    if (!tab && p.mode === "button") {
      btn.style.width = `${size}px`;
      btn.style.borderRadius = "999px";
      btn.style[corner === "bottom-right" ? "right" : "left"] = `${p.x}px`;
      btn.dataset["mode"] = "button";
      badge.style.left = "";
      badge.style.right = "-5px";
      // touch screens drag instead (also when a page's CSP drops our stylesheet)
      if (!open && !closedHidden && !matchMedia("(hover: none), (pointer: coarse)").matches) {
        // The "x" badge centred 4 px inside the button's top-left corner.
        const half = hideBox / 2;
        hide.style.left = hide.style.right = "";
        if (corner === "bottom-right") hide.style.right = `${p.x + size - 4 - half}px`;
        else hide.style.left = `${p.x + 4 - half}px`;
        hide.style.bottom = `${y + size - 4 - half}px`;
        hide.style.display = "flex";
      }
    } else {
      // Edge tab: a thin handle on the screen edge, still a full-height tap target.
      btn.style.width = `${EDGE_TAB}px`;
      btn.style.borderRadius = corner === "bottom-right" ? "8px 0 0 8px" : "0 8px 8px 0";
      btn.style[corner === "bottom-right" ? "right" : "left"] = "0px";
      btn.dataset["mode"] = "tab";
      badge.style.right = corner === "bottom-right" ? "" : "-9px";
      badge.style.left = corner === "bottom-right" ? "-9px" : "";
    }
    btn.dataset["corner"] = corner;
    const name = open ? closeLabel : collapsed ? showLabel : label;
    if (btn.getAttribute("aria-label") !== name) {
      btn.setAttribute("aria-label", name);
      btn.title = name;
    }
    lastShown = p.mode === "button" ? { ...p, y } : p;
    // where the stub paints the button next time (per form factor)
    if (!open && p.mode === "button") saveEarly({ [isPhone() ? "p" : "d"]: { corner: p.corner, x: p.x, y } });
  }

  const x0 = () => o.offset?.x ?? 16;
  const y0 = () => o.offset?.y ?? 16;

  // Placement runs in idle slices only: one probe position per slice while the slice has time left, so a long
  // placement on a slow phone is spread over several idle periods instead of one long task.
  let cancelIdle: (() => void) | null = null;
  let steps: Generator<void, Placement> | null = null;
  /** Last time the page changed (a foreign mutation, resize, scroll, animation end): placement waits for quiet. */
  let lastBusy = performance.now(); // the first placement waits for quiet too
  let waitingSince: number | null = null;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  function runPlacement(deadline: { timeRemaining(): number }) {
    cancelIdle = null;
    if (destroyed || open) return;
    // Never while the page animates or scrolls: wait until it has been quiet for SETTLE_MS (at most MAX_DEFER_MS,
    // for pages that never stop; then the steps still only use idle time).
    const now = performance.now();
    waitingSince ??= now;
    if (now - lastBusy < SETTLE_MS || animating()) {
      // A page that never settles still gets its button after MAX_DEFER_MS: in the product's corner, without any
      // probing (writes only); the probes run in the next quiet moment.
      if (now - waitingSince >= MAX_DEFER_MS && !placed && lastShown.mode === "hidden" && !closedHidden)
        if (!routeHidden(o, location.pathname) && !keyboardOpen()) {
          recolor();
          apply({ mode: "button", corner: o.corner ?? "bottom-right", x: x0(), y: y0() });
        }
      clearTimeout(quietTimer);
      quietTimer = setTimeout(() => {
        quietTimer = undefined;
        if (!cancelIdle) cancelIdle = idle(runPlacement, 1000);
      }, SETTLE_MS);
      return;
    }
    if (closedHidden || routeHidden(o, location.pathname) || keyboardOpen()) {
      steps = null;
      apply({ mode: "hidden" });
      return;
    }
    if (!steps) {
      // Colours first, in a slice of their own; the probes start in the next one.
      recolor();
      steps = placeSteps(o, isOurs);
      cancelIdle = idle(runPlacement, 1000);
      return;
    }
    // Hit tests must not see the button itself (visibility changes no layout).
    btn.style.visibility = hide.style.visibility = "hidden";
    try {
      do {
        const r = steps.next();
        if (r.done) {
          steps = null;
          waitingSince = null;
          placed = r.value;
          apply(r.value);
          return;
        }
      } while (deadline.timeRemaining() > 6);
    } finally {
      btn.style.visibility = hide.style.visibility = "";
    }
    cancelIdle = idle(runPlacement, 1000);
  }

  /** A finite CSS/Web animation of the page is running (endless spinners and marquees do not count). */
  function animating(): boolean {
    const all = document.getAnimations?.() ?? [];
    return all.some((a) => {
      if (a.playState !== "running") return false;
      const t = (a.effect as KeyframeEffect | null)?.target;
      if (t instanceof Element && isOurs(t)) return false;
      return Number.isFinite(a.effect?.getComputedTiming().endTime ?? Number.POSITIVE_INFINITY);
    });
  }

  /** Re-place now-ish: the next idle slice (open/close, route change, first placement). */
  function update() {
    if (destroyed) return;
    if (open) {
      cancelIdle?.();
      cancelIdle = null;
      steps = null;
      // Open: the close button where the launcher was (a tab grows to the full button); hidden when the panel
      // fills the screen (its own header closes it). Writes only.
      if (fullscreen) {
        btn.style.display = "none";
        hide.style.display = "none";
        btn.dataset["mode"] = "hidden";
        return;
      }
      openAt ??= lastShown.mode === "hidden" ? { corner: o.corner ?? "bottom-right", y: y0() } : lastShown;
      apply({ mode: "button", corner: openAt.corner, x: x0(), y: openAt.y });
      return;
    }
    // Closed again, keyboard or route changed: show the last computed placement at once (writes only, no layout
    // reads), then re-check it in idle time.
    if (closedHidden || routeHidden(o, location.pathname) || keyboardOpen()) apply({ mode: "hidden" });
    else if (placed) apply(placed);
    // Not placed yet (a page that never went quiet shows the unprobed button): back where it was before a
    // full-screen open hid it, never left hidden after a close.
    else if (lastShown.mode !== "hidden") apply(lastShown);
    // A placement in progress finishes (pages that change every few seconds would otherwise never get one); the
    // next settle or the periodic re-check catches what changed meanwhile.
    if (!cancelIdle && !quietTimer) cancelIdle = idle(runPlacement, 1000);
  }

  // Layout changes: wait until they settle (SETTLE_MS without another one), then re-place in idle time. Bursts
  // (animations adding nodes, lazy images, scrolling) cost one timer reset each, nothing else.
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    lastBusy = performance.now();
    if (destroyed || open) return;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(update, SETTLE_MS);
  }

  // Scrolling never collapses the button (owner 2026-12-11): it only re-checks the placement once scrolling stopped.
  const onScroll = () => schedule();
  // Theme switches (dark class, data-theme, prefers-color-scheme) recolour in idle time.
  let cancelColor: (() => void) | null = null;
  const onTheme = () => {
    cancelColor?.();
    cancelColor = idle(() => {
      cancelColor = null;
      recolor();
    }, 1000);
  };
  const scheme = window.matchMedia?.("(prefers-color-scheme: dark)");
  scheme?.addEventListener?.("change", onTheme);
  const themeObserver = new MutationObserver(onTheme);
  for (const el of [document.documentElement, document.body])
    themeObserver.observe(el, { attributes: true, attributeFilter: ["class", "data-theme", "data-mode", "style"] });
  // Page changes that can move things into the corner: nodes added/removed, class/style/hidden/open changes. Each
  // only resets the settle timer (O(1): the first foreign record decides), so a JS animation writing styles every
  // frame costs nothing and the launcher re-places once it has stopped. Our own nodes are ignored.
  const theirs = (n: Node) => !(n instanceof Element) || !isOurs(n);
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      if (!theirs(r.target)) continue;
      if (r.type === "childList" && ![...r.addedNodes, ...r.removedNodes].some(theirs)) continue;
      schedule();
      return;
    }
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "style", "hidden", "open", "aria-hidden"],
  });
  const resized = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : undefined;
  resized?.observe(document.documentElement);
  resized?.observe(document.body);
  const settled = (e: Event) => {
    if (!(e.target instanceof Element) || !isOurs(e.target)) schedule();
  };
  document.addEventListener("load", settled, { capture: true, passive: true });
  document.addEventListener("transitionend", settled, { capture: true, passive: true });
  document.addEventListener("animationend", settled, { capture: true, passive: true });
  // Route changes in single-page apps (a path compare, no layout work), and a slow safety re-check for changes
  // nothing reports (an endless animation, a canvas growing): only in truly idle time, only while visible.
  let tick = 0;
  const routeTimer = setInterval(() => {
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      update();
    } else if (++tick % 5 === 0 && document.visibilityState === "visible" && !open && !cancelIdle) {
      steps = null;
      cancelIdle = idle(runPlacement, 5000);
    }
  }, 1000);
  const onFocus = () => {
    update(); // keyboard open/closed: hide or show at once (cheap checks), re-check in idle time
    schedule();
  };
  window.addEventListener("resize", schedule, { passive: true });
  window.addEventListener("scroll", onScroll, { passive: true });
  window.visualViewport?.addEventListener("resize", schedule, { passive: true });
  document.addEventListener("focusin", onFocus, { passive: true });
  document.addEventListener("focusout", onFocus, { passive: true });
  window.addEventListener("popstate", update, { passive: true });
  if (early) {
    // Take the early button's place in this task (no frame without a button, no jump): same spot, then the usual
    // placement re-checks it once the page is quiet.
    const hadFocus = document.activeElement === early;
    if (!closedHidden && !routeHidden(o, location.pathname) && !keyboardOpen()) {
      const side = early.dataset["corner"] === "bottom-left" ? "bottom-left" : "bottom-right";
      const x = Number.parseFloat(side === "bottom-left" ? early.style.left : early.style.right);
      const y = Number.parseFloat(early.style.bottom);
      const p: Placement = {
        mode: "button",
        corner: side,
        x: early.dataset["mode"] === "tab" || !Number.isFinite(x) ? x0() : x,
        y: Number.isFinite(y) ? y : y0(),
      };
      lastShown = p;
      recolor();
      apply(p);
    }
    early.remove();
    if (hadFocus) btn.focus();
  }
  update();

  return {
    element: btn,
    update,
    setUnread(count) {
      unread = count;
      badge.hidden = open || count <= 0;
      badge.textContent = count > 9 ? "9+" : String(count);
      badge.setAttribute("aria-label", count === 1 ? "1 unread message" : `${count} unread messages`);
      // the button's name stays the label; the count is its description
      if (count > 0) btn.setAttribute("aria-describedby", badge.id);
      else btn.removeAttribute("aria-describedby");
    },
    setOpen(value, full) {
      full = value ? (full ?? fullscreen) : false;
      if (value === open && full === fullscreen) return;
      if (value && !open) {
        // Remember where the button is now (before the panel covers the page under it).
        openAt = lastShown.mode === "hidden" ? null : { corner: lastShown.corner, y: lastShown.y };
        if (lastShown.mode === "hidden") recolor(); // opened before the first placement (a Help button)
      }
      if (!value) openAt = null;
      open = value;
      fullscreen = full;
      showIcon(value);
      update();
    },
    get open() {
      return open;
    },
    anchor() {
      if (!open || fullscreen) return null;
      const at = openAt ?? (lastShown.mode === "hidden" ? { corner: o.corner ?? "bottom-right", y: y0() } : lastShown);
      return { corner: at.corner, x: x0(), bottom: at.y + launcherSize() + PANEL_GAP };
    },
    setControls(id) {
      if (id) btn.setAttribute("aria-controls", id);
      else btn.removeAttribute("aria-controls");
    },
    color() {
      return btn.style.getPropertyValue("--kit-sc-bg") || o.color;
    },
    destroy() {
      destroyed = true;
      trash?.remove();
      clearTimeout(pressTimer);
      observer.disconnect();
      themeObserver.disconnect();
      scheme?.removeEventListener?.("change", onTheme);
      resized?.disconnect();
      cancelIdle?.();
      cancelColor?.();
      document.removeEventListener("load", settled, true);
      document.removeEventListener("transitionend", settled, true);
      document.removeEventListener("animationend", settled, true);
      clearInterval(routeTimer);
      clearTimeout(settleTimer);
      clearTimeout(quietTimer);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", onScroll);
      window.visualViewport?.removeEventListener("resize", schedule);
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("focusout", onFocus);
      window.removeEventListener("popstate", update);
      btn.remove();
      hide.remove();
    },
  };
}
