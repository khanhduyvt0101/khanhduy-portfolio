/**
 * The launcher at first paint, before anything loads (owner 2026-12-11): the product's stub draws the chat button
 * itself, from inline SVG and CSSOM styles only (no network, no stylesheet, CSP-safe), in the colour and spot the
 * hosted SDK last used on this site (localStorage `EARLY_KEY`, written by the SDK), else the brand colour from the
 * page's CSS variables. The SDK later swaps it for its own button in the same frame (`adoptEarly` in launcher.ts),
 * so it never flickers or jumps. A site where chat was off last time paints nothing.
 *
 * `paintEarly` is self-contained (no imports, no inner functions, no closures): the React component also inlines it
 * as a tiny `<script>` in the server-rendered HTML (`earlyScript`), so the button shows before hydration. Static sites
 * whose CSP allows no inline script (`script-src 'self'`, no server render, no nonce) ship it as a same-origin file
 * instead (`earlyFile`, `earlyTag`, Vite plugin `supportChatEarly` in vite.ts): one render-blocking `<script src>` in
 * <head> that paints the button the moment <body> exists, so it shows with the first frame, not when the app bundle
 * runs (that was 1-7 s after first paint on a static site over 4G).
 */

export const EARLY_KEY = "kit-support-chat:early";
export const LAUNCHER_ID = "kit-support-chat-launcher";

/** Spot of the button per form factor (phone <= 640 px wide, else desktop): right/left inset and bottom inset. */
export interface EarlySpot {
  corner: "bottom-right" | "bottom-left";
  x: number;
  y: number;
}

/** What the SDK last showed on this site (stored as JSON under `EARLY_KEY`). */
export interface EarlyState {
  v: 1;
  /** The config route said chat is off here: paint nothing. */
  off?: boolean;
  bg?: string;
  fg?: string;
  /** A contrast ring around the button (dark brand on a dark page). */
  ring?: string;
  label?: string;
  d?: EarlySpot;
  p?: EarlySpot;
}

export interface EarlyOptions {
  corner?: "bottom-right" | "bottom-left";
  offset?: { x?: number; y?: number };
  color?: string;
  colorVars?: string[];
  label?: string;
  /** No launcher while closed (`launcher: false`): paint nothing. */
  off?: boolean;
  /** Route prefixes, and regular expressions as `{ r: source, f: flags }`, where the launcher never shows. */
  hide?: (string | { r: string; f?: string })[];
}

/**
 * Paints the launcher now (or returns the one already there). Null when chat was off last time, on a hidden route,
 * or before <body> exists. `parent`: where the button goes (default <body>; the React component's own element).
 */
export function paintEarly(o: EarlyOptions | null, parent?: Element | null): HTMLButtonElement | null {
  try {
    let d = document;
    let found = d.getElementById("kit-support-chat-launcher") as HTMLButtonElement | null;
    if (found) return found;
    let host = parent || d.body;
    if (!host || !window.matchMedia || !window.localStorage) return null;
    o = o || {};
    let s: EarlyState | null = null;
    let tab = false;
    try {
      s = JSON.parse(localStorage.getItem("kit-support-chat:early") || "null") as EarlyState | null;
      tab = localStorage.getItem("kit-support-chat:collapsed") === "1";
    } catch (_e) {
      s = null;
    }
    if (o.off || (s && s.off)) return null;
    let path = location.pathname;
    let hide = o.hide || [];
    for (let h = 0; h < hide.length; h++) {
      let rule = hide[h] as string | { r: string; f?: string };
      if (typeof rule === "string") {
        if (path === rule || path.indexOf(rule.charAt(rule.length - 1) === "/" ? rule : rule + "/") === 0) return null;
      } else if (rule && new RegExp(rule.r, rule.f || "").test(path)) return null;
    }
    let phone = matchMedia("(max-width: 640px)").matches;
    let size = phone ? 44 : 48;
    let spot = s ? (phone ? s.p : s.d) : undefined;
    let corner = (spot && spot.corner) || o.corner || "bottom-right";
    let x = spot ? spot.x : Math.max(o.offset && o.offset.x != null ? o.offset.x : 16, 10);
    let y = spot ? spot.y : Math.max(o.offset && o.offset.y != null ? o.offset.y : 16, 10);
    let bg = s && s.bg;
    let fg = s && s.fg;
    let ring = s && s.ring;
    if (!bg || !fg) {
      // First visit: the page's brand variable (plain colour or bare channels), else the product colour, else text.
      let cs = getComputedStyle(d.body || d.documentElement);
      let names = o.colorVars || [
        "--brand",
        "--color-brand",
        "--brand-color",
        "--primary",
        "--color-primary",
        "--accent-color",
      ];
      bg = "";
      for (let i = 0; i < names.length && !bg; i++) {
        let raw = cs.getPropertyValue(names[i] as string).trim();
        if (!raw) continue;
        let forms = [raw, "hsl(" + raw + ")", "oklch(" + raw + ")", "rgb(" + raw + ")"];
        for (let j = 0; j < forms.length; j++) {
          if (CSS.supports("color", forms[j] as string)) {
            bg = forms[j] as string;
            break;
          }
        }
      }
      bg = bg || o.color || cs.color || "#1f2328";
      // White or black icon, whichever contrasts more; a light/dark ring when the button would vanish into the page.
      let c = d.createElement("canvas").getContext("2d", { willReadFrequently: true });
      let lum = [0, 0];
      let colors = [
        bg,
        cs.backgroundColor && cs.backgroundColor !== "rgba(0, 0, 0, 0)"
          ? cs.backgroundColor
          : getComputedStyle(d.documentElement).backgroundColor,
      ];
      for (let k = 0; k < 2 && c; k++) {
        c.clearRect(0, 0, 1, 1);
        c.fillStyle = "#fff";
        c.fillRect(0, 0, 1, 1);
        c.fillStyle = (colors[k] as string) || "#fff";
        c.fillRect(0, 0, 1, 1);
        let px = c.getImageData(0, 0, 1, 1).data;
        let l = 0;
        for (let ch = 0; ch < 3; ch++) {
          let v = (px[ch] as number) / 255;
          l += [0.2126, 0.7152, 0.0722][ch]! * (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        }
        lum[k] = l;
      }
      fg = 1.05 / ((lum[0] as number) + 0.05) >= ((lum[0] as number) + 0.05) / 0.05 ? "#ffffff" : "#000000";
      let hi = Math.max(lum[0] as number, lum[1] as number);
      let lo = Math.min(lum[0] as number, lum[1] as number);
      if ((hi + 0.05) / (lo + 0.05) < 3) ring = (lum[1] as number) < 0.2 ? "#ffffff" : "#000000";
    }
    let b = d.createElement("button");
    b.type = "button";
    b.id = "kit-support-chat-launcher";
    b.setAttribute("data-watch-block", "");
    b.setAttribute("data-early", "");
    b.setAttribute("data-corner", corner);
    let label = o.label || (s && s.label) || "Chat with us";
    b.setAttribute("aria-label", label);
    b.setAttribute("aria-expanded", "false");
    b.title = label;
    b.innerHTML =
      '<span data-icon="chat"><svg viewBox="0 0 24 24" width="55%" height="55%" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg></span>';
    // CSSOM writes only (a strict CSP's style-src does not govern them; style attributes in markup it would drop)
    let icon = (b.firstChild as HTMLElement).style;
    icon.position = "absolute";
    icon.inset = "0";
    icon.display = "flex";
    icon.alignItems = "center";
    icon.justifyContent = "center";
    icon.pointerEvents = "none";
    let st = b.style;
    st.position = "fixed";
    st.zIndex = "2147483000";
    st.display = "flex";
    st.alignItems = "center";
    st.justifyContent = "center";
    st.border = "0";
    st.padding = "0";
    st.margin = "0";
    st.cursor = "pointer";
    st.overflow = "visible";
    st.setProperty("contain", "layout style");
    st.setProperty("--kit-sc-bg", bg);
    st.setProperty("--kit-sc-fg", fg as string);
    st.background = bg;
    st.color = fg as string;
    st.boxShadow = (ring ? "0 0 0 2px " + ring + "," : "") + "0 2px 8px rgba(0,0,0,.18)";
    st.height = size + "px";
    st.bottom = y + "px";
    if (tab) {
      // the visitor collapsed it to the edge tab (always on the right edge)
      st.width = "12px";
      st.right = "0px";
      st.borderRadius = "8px 0 0 8px";
      (b.firstChild as HTMLElement).style.visibility = "hidden";
      b.setAttribute("data-corner", "bottom-right");
      b.setAttribute("data-mode", "tab");
    } else {
      st.width = size + "px";
      st.borderRadius = "999px";
      if (corner === "bottom-left") st.left = x + "px";
      else st.right = x + "px";
      b.setAttribute("data-mode", "button");
    }
    // A click before the SDK is there: remembered, the stub opens the chat as soon as it mounts.
    b.onclick = function () {
      (window as Window & { __kitSupportChatOpen?: boolean }).__kitSupportChatOpen = true;
      b.style.opacity = ".7";
      d.dispatchEvent(new Event("kit-support-chat:early-open"));
    };
    host.appendChild(b);
    return b;
  } catch (_e) {
    return null;
  }
}

/** The early button's options from the stub's launcher options (route RegExps as source + flags). */
export function earlyOptions(
  launcher:
    | {
        corner?: "bottom-right" | "bottom-left";
        offset?: { x?: number; y?: number };
        color?: string;
        colorVars?: string[];
        label?: string;
        hideOn?: (string | RegExp)[];
      }
    | false
    | undefined,
): EarlyOptions {
  if (launcher === false) return { off: true };
  const l = launcher ?? {};
  const o: EarlyOptions = {};
  if (l.corner) o.corner = l.corner;
  if (l.offset) o.offset = l.offset;
  if (l.color) o.color = l.color;
  if (l.colorVars) o.colorVars = l.colorVars;
  if (l.label) o.label = l.label;
  if (l.hideOn) o.hide = l.hideOn.map((p) => (typeof p === "string" ? p : { r: p.source, f: p.flags }));
  return o;
}

/**
 * The inline script for server-rendered pages: paints the button while the HTML streams in, before any bundle
 * runs. Put it inside the component's own element (the button goes there). `<` is escaped so the JSON cannot close
 * the script element.
 */
export function earlyScript(o: EarlyOptions): string {
  const json = JSON.stringify(o).replace(/</g, "\\u003c");
  return `(${paintEarly.toString()})(${json},document.currentScript&&document.currentScript.parentNode)`;
}

/** ` nonce="…"` for the early script, escaped; empty without a nonce. */
export function nonceAttr(nonce: string | undefined): string {
  return nonce ? ` nonce="${nonce.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}"` : "";
}

/** The early script's file name at the site's root (same origin: `script-src 'self'` allows it). */
export const EARLY_FILE = "support-chat-early.js";

/**
 * The early script as a file for static sites (serve it at `/${EARLY_FILE}`, load it with `earlyTag`). It reads its
 * options from its own tag's `data-options` (JSON of `EarlyOptions`) and paints into <body>: at once when the tag is
 * in <body>, else the moment the parser creates <body> (a MutationObserver callback runs before the first frame), so
 * a tag in <head> after the stylesheets paints with the first frame and already sees the brand CSS variables.
 */
export function earlyFile(): string {
  return `/* support chat: the launcher at first paint (@kit/support-chat earlyFile; options in the tag's data-options) */
(function () {
  var d = document, s = d.currentScript, o = null, p = ${paintEarly.toString()};
  try { o = JSON.parse((s && s.getAttribute("data-options")) || "null"); } catch (e) { o = null; }
  function go() { if (!d.body) return false; p(o, null); return true; }
  if (go()) return;
  var m = new MutationObserver(function () { if (go()) m.disconnect(); });
  m.observe(d.documentElement, { childList: true });
  d.addEventListener("DOMContentLoaded", function () { m.disconnect(); go(); });
})();
`;
}

/**
 * The tag that loads `earlyFile` for a static page: put it in <head> after the stylesheets (render-blocking on
 * purpose: tiny, same origin, cached). No inline code, so `script-src 'self'` is enough. Attribute values escaped.
 */
export function earlyTag(o: EarlyOptions, src = `/${EARLY_FILE}`): string {
  const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return `<script src="${esc(src)}" data-options="${esc(JSON.stringify(o))}"></script>`;
}
