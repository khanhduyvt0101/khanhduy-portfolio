/**
 * The open chat panel, seen from the page: where the desk's frame sits (right above the launcher, which is the close
 * button while the chat is open) and a skeleton shown on the click while the desk's frame is still loading, so the
 * chat opens at once even on a slow network.
 */
import { setPageCss } from "./css.ts";
import type { Anchor } from "./launcher.ts";

export const SKELETON_ID = "kit-support-chat-skeleton";
/** The desk shows its panel full screen up to this viewport width (its own header then has the close button). */
export const DESK_FULLSCREEN_MAX = 600;
const PANEL_WIDTH = 400;
const PANEL_MAX_HEIGHT = 700;
/** Space kept free above the panel. */
const TOP_GAP = 16;

const panelHeight = (bottom: number) => `min(${PANEL_MAX_HEIGHT}px, calc(100dvh - ${bottom + TOP_GAP}px))`;

/** The desk's frame fills the screen (phones). */
export function isFullscreen(frame: HTMLElement): boolean {
  if (frame.style.width === "100vw" || frame.style.height === "100dvh") return true;
  const r = frame.getBoundingClientRect();
  return r.width >= window.innerWidth - 2 && r.height >= window.innerHeight * 0.9;
}

/**
 * Puts the desk's (not full-screen) frame right above the launcher on the launcher's side. The desk places it from
 * its own corner settings, which know nothing about where the launcher moved to avoid the page. Writes only what
 * differs, so a style observer calling this again does not loop.
 */
export function anchorFrame(frame: HTMLElement, a: Anchor): void {
  const side = a.corner === "bottom-right" ? "right" : "left";
  const other = side === "right" ? "left" : "right";
  const want: Record<string, string> = {
    [side]: `${a.x}px`,
    [other]: "auto",
    top: "auto",
    bottom: `${a.bottom}px`,
    maxWidth: `calc(100vw - ${a.x * 2}px)`,
    transformOrigin: `bottom ${side}`,
  };
  // Expanded (wider) desk panel: full height above the launcher; normal: at most the desk's own height.
  const expanded = Number.parseFloat(frame.style.width) > PANEL_WIDTH;
  want["height"] = expanded ? `calc(100dvh - ${a.bottom + TOP_GAP}px)` : panelHeight(a.bottom);
  const style = frame.style as unknown as Record<string, string>;
  for (const [k, v] of Object.entries(want)) if (style[k] !== v) style[k] = v;
}

let styled = false;
function addStyle() {
  if (styled) return;
  styled = true;
  const S = `#${SKELETON_ID}`;
  setPageCss(
    "kit-support-chat-style",
    `@keyframes kit-sc-shimmer{from{background-position:150% 0}to{background-position:-50% 0}}` +
      `${S} [data-bone]{border-radius:14px;background:linear-gradient(90deg,var(--kit-sc-bone) 30%,var(--kit-sc-bone-hi) 50%,var(--kit-sc-bone) 70%) 0 0/300% 100%;animation:kit-sc-shimmer 1.4s linear infinite}` +
      `@keyframes kit-sc-in{from{opacity:0;transform:translateY(8px) scale(.97)}}` +
      `${S}{animation:kit-sc-in 160ms ease-out;transition:opacity 150ms ease-out;--kit-sc-surface:#ffffff;--kit-sc-text:#1f2328;--kit-sc-muted:#59636e;--kit-sc-bone:rgba(127,127,127,.16);--kit-sc-bone-hi:rgba(127,127,127,.32)}` +
      `@media (prefers-color-scheme:dark){${S}{--kit-sc-surface:#16181d;--kit-sc-text:#e6e8eb;--kit-sc-muted:#9aa3ad;--kit-sc-bone:rgba(255,255,255,.08);--kit-sc-bone-hi:rgba(255,255,255,.18)}}` +
      `${S}[data-gone]{opacity:0}` +
      `@keyframes kit-sc-dot{0%,80%,100%{opacity:.25}40%{opacity:1}}${S} [data-dot]{animation:kit-sc-dot 1.2s infinite}` +
      `${S} [data-dot]:nth-child(2){animation-delay:.2s}${S} [data-dot]:nth-child(3){animation-delay:.4s}` +
      `@media (prefers-reduced-motion:reduce){${S},${S} [data-bone],${S} [data-dot]{animation:none;transition:none}}`,
  );
}

/** The panel surface (white / near-black by the visitor's colour scheme), also behind the desk's frame. */
export const surface = (): string =>
  typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches ? "#16181d" : "#ffffff";

type Words = { connecting: string; slow: string; retry: string; email: string };
const WORDS: Record<string, Words> = {
  en: {
    connecting: "Connecting…",
    slow: "The chat is taking longer than usual to load.",
    retry: "Try again",
    email: "Email us",
  },
  vi: {
    connecting: "Đang kết nối…",
    slow: "Khung chat tải lâu hơn bình thường.",
    retry: "Thử lại",
    email: "Gửi email cho chúng tôi",
  },
  de: {
    connecting: "Verbinden…",
    slow: "Der Chat lädt länger als üblich.",
    retry: "Erneut versuchen",
    email: "E-Mail an uns",
  },
  fr: {
    connecting: "Connexion…",
    slow: "Le chat met plus de temps que d’habitude à se charger.",
    retry: "Réessayer",
    email: "Nous écrire",
  },
  es: {
    connecting: "Conectando…",
    slow: "El chat está tardando más de lo normal en cargar.",
    retry: "Reintentar",
    email: "Escríbenos",
  },
  pt: {
    connecting: "Conectando…",
    slow: "O chat está demorando mais que o normal para carregar.",
    retry: "Tentar novamente",
    email: "Envie um e-mail",
  },
  it: {
    connecting: "Connessione…",
    slow: "La chat sta impiegando più del solito a caricarsi.",
    retry: "Riprova",
    email: "Scrivici",
  },
  nl: {
    connecting: "Verbinden…",
    slow: "De chat laadt langzamer dan normaal.",
    retry: "Opnieuw proberen",
    email: "Mail ons",
  },
  ja: {
    connecting: "接続中…",
    slow: "チャットの読み込みに時間がかかっています。",
    retry: "再試行",
    email: "メールで問い合わせ",
  },
  ko: {
    connecting: "연결 중…",
    slow: "채팅을 불러오는 데 평소보다 오래 걸리고 있어요.",
    retry: "다시 시도",
    email: "이메일 보내기",
  },
  zh: { connecting: "正在连接…", slow: "聊天加载时间比平时长。", retry: "重试", email: "给我们发邮件" },
};
/** Loading / fallback copy in the page's language (`<html lang>` or the chat's language), English otherwise. */
export function words(lang: string | undefined): Words {
  const code = (lang || "en").toLowerCase().split(/[-_]/)[0] as string;
  return WORDS[code] ?? (WORDS["en"] as Words);
}

const esc = (v: string) => v.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** The product's name and logo as the page states them (og:site_name / application-name, the touch or site icon). */
export function pageBrand(): { name: string; logo: string | null } {
  const meta = (sel: string) => document.querySelector<HTMLMetaElement>(sel)?.content?.trim() || "";
  const name =
    meta('meta[property="og:site_name"]') ||
    meta('meta[name="application-name"]') ||
    meta('meta[name="apple-mobile-web-app-title"]') ||
    (document.title.split(/\s[|–—-]\s/).pop() ?? "").trim() ||
    location.hostname.replace(/^www\./, "");
  const icon =
    document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]') ??
    document.querySelector<HTMLLinkElement>('link[rel~="icon"][type="image/svg+xml"]') ??
    document.querySelector<HTMLLinkElement>('link[rel~="icon"]');
  return { name, logo: icon?.href || null };
}

export interface SkeletonOptions {
  /** Above the launcher; null = full screen (phones, or no launcher to sit above). */
  anchor: Anchor | null;
  /** Header colours: the launcher's (brand) background and its contrast-picked text colour. */
  color?: string | undefined;
  textColor?: string | undefined;
  label: string;
  closeLabel: string;
  name?: string | undefined;
  logo?: string | null | undefined;
  language?: string | undefined;
  /** "Email us" fallback after the timeout (omitted when the site has no address). */
  email?: string | null | undefined;
  onClose: () => void;
  onRetry?: () => void;
}

/**
 * Shows the branded loading panel where the desk's panel will appear, sized like it: header in the brand colour
 * with the product's logo and name, shimmering message bubbles, "Connecting…". Full screen it has its own close
 * button. `slowSkeleton()` turns it into the retry / email fallback; `hideSkeleton(true)` cross-fades it out.
 */
export function showSkeleton(o: SkeletonOptions): HTMLElement {
  addStyle();
  document.getElementById(SKELETON_ID)?.remove();
  const full = !o.anchor || window.innerWidth <= DESK_FULLSCREEN_MAX;
  const w = words(o.language ?? document.documentElement.lang);
  const el = document.createElement("div");
  el.id = SKELETON_ID;
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-label", o.label);
  el.setAttribute("aria-busy", "true");
  if (o.email) el.dataset["email"] = o.email;
  const bg = o.color ?? "#1f2328";
  const fg = o.textColor ?? "#ffffff";
  const bone = (wd: string, h: number, extra = "") =>
    `<span data-bone style="display:block;width:${wd};height:${h}px;${extra}"></span>`;
  const logo = o.logo
    ? `<img src="${esc(o.logo)}" alt="" width="36" height="36" style="width:36px;height:36px;border-radius:50%;object-fit:cover;background:#fff;flex:none">`
    : `<span style="width:36px;height:36px;border-radius:50%;flex:none;background:rgba(255,255,255,.25)"></span>`;
  el.innerHTML =
    `<div style="display:flex;align-items:center;gap:12px;min-height:64px;padding:0 14px;background:${esc(bg)};color:${esc(fg)}">` +
    `${logo}<div style="display:flex;flex-direction:column;min-width:0"><strong style="font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(o.name ?? "")}</strong>` +
    `<span data-status style="font-size:12px;opacity:.85">${esc(w.connecting)}</span></div>` +
    (full
      ? `<button type="button" data-close aria-label="${esc(o.closeLabel)}" style="margin-left:auto;display:flex;align-items:center;justify-content:center;width:40px;height:40px;border:0;border-radius:8px;background:transparent;color:inherit;cursor:pointer"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`
      : "") +
    `</div><div data-body style="flex:1;display:flex;flex-direction:column;gap:12px;padding:18px 16px;overflow:hidden">` +
    `<div style="display:flex;gap:8px;align-items:flex-end">${bone("28px", 28, "border-radius:50%;flex:none")}${bone("62%", 44)}</div>` +
    `<div style="display:flex;gap:8px;align-items:flex-end">${bone("28px", 28, "border-radius:50%;flex:none;visibility:hidden")}${bone("44%", 32)}</div>` +
    `<div style="display:flex;justify-content:flex-end">${bone("52%", 38, `opacity:.6`)}</div>` +
    `<div aria-live="polite" style="margin-top:auto;text-align:center;color:var(--kit-sc-muted);font-size:13px">${esc(w.connecting.replace(/…$/, ""))}<span data-dot>.</span><span data-dot>.</span><span data-dot>.</span></div>` +
    `</div>` +
    `<div style="margin:8px;height:56px;border:1px solid rgba(127,127,127,.25);border-radius:12px;display:flex;align-items:center;justify-content:flex-end;padding:0 8px">` +
    `<span style="width:36px;height:36px;border-radius:50%;background:${esc(bg)};opacity:.5"></span></div>`;
  const base: Partial<CSSStyleDeclaration> = {
    position: "fixed",
    zIndex: "2147482999",
    display: "flex",
    flexDirection: "column",
    boxSizing: "border-box",
    background: "var(--kit-sc-surface)",
    color: "var(--kit-sc-text)",
    font: "14px/1.4 system-ui,sans-serif",
  };
  Object.assign(el.style, base);
  if (full) {
    Object.assign(el.style, { inset: "0", width: "100vw", height: "100dvh" } satisfies Partial<CSSStyleDeclaration>);
  } else {
    const a = o.anchor as Anchor;
    const side = a.corner === "bottom-right" ? "right" : "left";
    Object.assign(el.style, {
      [side]: `${a.x}px`,
      bottom: `${a.bottom}px`,
      width: `${PANEL_WIDTH}px`,
      maxWidth: `calc(100vw - ${a.x * 2}px)`,
      height: panelHeight(a.bottom),
      borderRadius: "20px",
      boxShadow: "rgba(9,14,21,.35) 0 5px 40px 0",
      overflow: "hidden",
    });
  }
  el.querySelector("[data-close]")?.addEventListener("click", () => o.onClose());
  el.addEventListener("click", (e) => {
    if ((e.target as Element | null)?.closest?.("[data-retry]")) o.onRetry?.();
  });
  document.body.appendChild(el);
  return el;
}

/** The desk did not get ready in time: a retry button and, when the site has an address, an "Email us" link. */
export function slowSkeleton(language?: string): void {
  const el = document.getElementById(SKELETON_ID);
  const body = el?.querySelector<HTMLElement>("[data-body]");
  if (!el || !body) return;
  const w = words(language ?? document.documentElement.lang);
  el.setAttribute("aria-busy", "false");
  el.dataset["slow"] = "";
  const status = el.querySelector("[data-status]");
  if (status) status.textContent = "";
  const email = el.dataset["email"];
  body.innerHTML =
    `<div role="alert" style="margin:auto;display:flex;flex-direction:column;align-items:center;gap:14px;text-align:center;padding:0 12px">` +
    `<p style="margin:0">${esc(w.slow)}</p>` +
    `<button type="button" data-retry style="font:inherit;padding:8px 18px;border-radius:999px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer">${esc(w.retry)}</button>` +
    (email ? `<a data-email href="mailto:${esc(email)}" style="color:inherit">${esc(w.email)}</a>` : "") +
    `</div>`;
}

/** Removes the loading panel; `fade`: cross-fades it out (150 ms) over the desk's frame fading in. */
export function hideSkeleton(fade = false): void {
  const el = document.getElementById(SKELETON_ID);
  if (!el) return;
  if (!fade || matchMedia("(prefers-reduced-motion: reduce)").matches) {
    el.remove();
    return;
  }
  if (el.hasAttribute("data-gone")) return;
  el.setAttribute("data-gone", "");
  el.style.pointerEvents = "none";
  setTimeout(() => el.remove(), 170);
}

/** The desk's frame: hidden (opacity 0, the panel surface behind it) until the desk says it is ready. */
export function veilFrame(frame: HTMLElement, ready: boolean): void {
  const bg = surface();
  if (frame.style.background !== bg) frame.style.background = bg;
  frame.style.colorScheme = "light dark";
  const want = ready ? "1" : "0";
  if (frame.style.opacity !== want) {
    frame.style.transition = "opacity 150ms ease-out";
    frame.style.opacity = want;
  }
}
