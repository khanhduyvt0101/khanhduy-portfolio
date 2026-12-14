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

type Words = {
  connecting: string;
  slow: string;
  retry: string;
  email: string;
  resume: string;
  fresh: string;
  placeholder: string;
  send: string;
  queued: string;
};
const WORDS: Record<string, Words> = {
  en: {
    connecting: "Connecting…",
    slow: "The chat is taking longer than usual to load.",
    retry: "Try again",
    email: "Email us",

    resume: "Loading your conversation…",
    fresh: "Starting a new chat…",
    placeholder: "Write a message…",
    send: "Send",
    queued: "Sends when connected",
  },
  vi: {
    connecting: "Đang kết nối…",
    slow: "Khung chat tải lâu hơn bình thường.",
    retry: "Thử lại",
    email: "Gửi email cho chúng tôi",

    resume: "Đang tải cuộc trò chuyện…",
    fresh: "Đang bắt đầu cuộc trò chuyện mới…",
    placeholder: "Nhập tin nhắn…",
    send: "Gửi",
    queued: "Sẽ gửi khi kết nối xong",
  },
  de: {
    connecting: "Verbinden…",
    slow: "Der Chat lädt länger als üblich.",
    retry: "Erneut versuchen",
    email: "E-Mail an uns",

    resume: "Dein Gespräch wird geladen…",
    fresh: "Neuer Chat wird gestartet…",
    placeholder: "Nachricht schreiben…",
    send: "Senden",
    queued: "Wird nach dem Verbinden gesendet",
  },
  fr: {
    connecting: "Connexion…",
    slow: "Le chat met plus de temps que d’habitude à se charger.",
    retry: "Réessayer",
    email: "Nous écrire",

    resume: "Chargement de votre conversation…",
    fresh: "Démarrage d’une nouvelle discussion…",
    placeholder: "Écrivez un message…",
    send: "Envoyer",
    queued: "Envoyé dès la connexion",
  },
  es: {
    connecting: "Conectando…",
    slow: "El chat está tardando más de lo normal en cargar.",
    retry: "Reintentar",
    email: "Escríbenos",

    resume: "Cargando tu conversación…",
    fresh: "Iniciando un chat nuevo…",
    placeholder: "Escribe un mensaje…",
    send: "Enviar",
    queued: "Se enviará al conectar",
  },
  pt: {
    connecting: "Conectando…",
    slow: "O chat está demorando mais que o normal para carregar.",
    retry: "Tentar novamente",
    email: "Envie um e-mail",

    resume: "Carregando sua conversa…",
    fresh: "Iniciando um novo chat…",
    placeholder: "Escreva uma mensagem…",
    send: "Enviar",
    queued: "Será enviada ao conectar",
  },
  it: {
    connecting: "Connessione…",
    slow: "La chat sta impiegando più del solito a caricarsi.",
    retry: "Riprova",
    email: "Scrivici",

    resume: "Caricamento della conversazione…",
    fresh: "Avvio di una nuova chat…",
    placeholder: "Scrivi un messaggio…",
    send: "Invia",
    queued: "Verrà inviato appena connesso",
  },
  nl: {
    connecting: "Verbinden…",
    slow: "De chat laadt langzamer dan normaal.",
    retry: "Opnieuw proberen",
    email: "Mail ons",

    resume: "Je gesprek wordt geladen…",
    fresh: "Nieuwe chat wordt gestart…",
    placeholder: "Schrijf een bericht…",
    send: "Versturen",
    queued: "Wordt verstuurd zodra er verbinding is",
  },
  ja: {
    connecting: "接続中…",
    slow: "チャットの読み込みに時間がかかっています。",
    retry: "再試行",
    email: "メールで問い合わせ",

    resume: "会話を読み込み中…",
    fresh: "新しいチャットを開始中…",
    placeholder: "メッセージを入力…",
    send: "送信",
    queued: "接続後に送信されます",
  },
  ko: {
    connecting: "연결 중…",
    slow: "채팅을 불러오는 데 평소보다 오래 걸리고 있어요.",
    retry: "다시 시도",
    email: "이메일 보내기",

    resume: "대화를 불러오는 중…",
    fresh: "새 채팅을 시작하는 중…",
    placeholder: "메시지를 입력하세요…",
    send: "보내기",
    queued: "연결되면 전송됩니다",
  },
  zh: {
    connecting: "正在连接…",
    slow: "聊天加载时间比平时长。",
    retry: "重试",
    email: "给我们发邮件",
    resume: "正在加载你的对话…",
    fresh: "正在开始新的聊天…",
    placeholder: "输入消息…",
    send: "发送",
    queued: "连接后发送",
  },
};
/** Loading / fallback copy in the page's language (`<html lang>` or the chat's language), English otherwise. */
export function words(lang: string | undefined): Words {
  const code = (lang || "en").toLowerCase().split(/[-_]/)[0] as string;
  return WORDS[code] ?? (WORDS["en"] as Words);
}

/**
 * Our markup carries its inline styles as `data-s` and they are applied through CSSOM here: a strict CSP
 * (`style-src` without 'unsafe-inline') drops `style` attributes parsed from markup (WebKit and Chromium
 * alike), but never governs CSSOM writes. Owner 2026-12-11: the loading panel showed unstyled on iPhone Safari.
 */
export function cssom(root: Element): void {
  const all = [root, ...Array.from(root.querySelectorAll<HTMLElement>("[data-s]"))] as HTMLElement[];
  for (const n of all) {
    const v = n.getAttribute?.("data-s");
    if (v === null || v === undefined) continue;
    n.style.cssText = v;
    n.removeAttribute("data-s");
  }
}

/** The panel's own styles took effect (a strict page or an old browser can refuse them): never show raw markup. */
export function panelStyled(el: HTMLElement): boolean {
  const head = el.firstElementChild as HTMLElement | null;
  return getComputedStyle(el).position === "fixed" && !!head && getComputedStyle(head).display === "flex";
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
  /** Loading step shown in the header and the body (default "connecting"). */
  step?: SkeletonStep;
  /** The last messages of the visitor's conversation (cached by the page): shown greyed until the chat is live. */
  recent?: RecentMessage[];
  /** A message written here before the chat is live: queued by the loader, sent once the desk is ready. */
  onSend?: (text: string) => void;
}

export type SkeletonStep = "connecting" | "resume" | "fresh";
export interface RecentMessage {
  me: boolean;
  text: string;
}

const stepText = (w: Words, step: SkeletonStep) =>
  step === "resume" ? w.resume : step === "fresh" ? w.fresh : w.connecting;

const SEND_ICON =
  '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';

function bubble(m: RecentMessage, bg: string, fg: string, note?: string): string {
  const mine = m.me;
  return (
    `<div data-msg data-s="display:flex;flex-direction:column;align-items:${mine ? "flex-end" : "flex-start"}">` +
    `<div data-s="max-width:80%;padding:8px 12px;border-radius:14px;white-space:pre-wrap;overflow-wrap:anywhere;${mine ? `background:${esc(bg)};color:${esc(fg)}` : "background:var(--kit-sc-bone-hi,rgba(127,127,127,.25));color:var(--kit-sc-text)"}">${esc(m.text)}</div>` +
    (note ? `<span data-s="font-size:11px;color:var(--kit-sc-muted,#6b7280);margin-top:2px">${esc(note)}</span>` : "") +
    `</div>`
  );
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
  const step = stepText(w, o.step ?? "connecting");
  const recent = (o.recent ?? []).filter((m) => m.text).slice(-6);
  const el = document.createElement("div");
  el.id = SKELETON_ID;
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-label", o.label);
  el.setAttribute("aria-busy", "true");
  if (o.email) el.dataset["email"] = o.email;
  const bg = o.color ?? "#1f2328";
  const fg = o.textColor ?? "#ffffff";
  const bone = (wd: string, h: number, extra = "") =>
    `<span data-bone data-s="display:block;width:${wd};height:${h}px;${extra}"></span>`;
  const logo = o.logo
    ? `<img src="${esc(o.logo)}" alt="" width="36" height="36" data-s="width:36px;height:36px;border-radius:50%;object-fit:cover;background:#fff;flex:none">`
    : `<span data-s="width:36px;height:36px;border-radius:50%;flex:none;background:rgba(255,255,255,.25)"></span>`;
  el.innerHTML =
    `<div data-s="display:flex;align-items:center;gap:12px;min-height:64px;padding:0 14px;background:${esc(bg)};color:${esc(fg)}">` +
    `${logo}<div data-s="display:flex;flex-direction:column;min-width:0"><strong data-s="font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(o.name ?? "")}</strong>` +
    `<span data-status data-s="font-size:12px;opacity:.85">${esc(step)}</span></div>` +
    (full
      ? `<button type="button" data-close aria-label="${esc(o.closeLabel)}" data-s="margin-left:auto;display:flex;align-items:center;justify-content:center;width:40px;height:40px;border:0;border-radius:8px;background:transparent;color:inherit;cursor:pointer"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`
      : "") +
    `</div><div data-body data-s="flex:1;display:flex;flex-direction:column;gap:12px;padding:18px 16px;overflow:hidden">` +
    (recent.length
      ? // the cached conversation, greyed until the live one replaces it
        `<div data-recent data-s="display:flex;flex-direction:column;gap:8px;margin-top:auto;opacity:.55">${recent.map((m) => bubble(m, bg, fg)).join("")}</div>`
      : `<div data-s="display:flex;gap:8px;align-items:flex-end">${bone("28px", 28, "border-radius:50%;flex:none")}${bone("62%", 44)}</div>` +
        `<div data-s="display:flex;gap:8px;align-items:flex-end">${bone("28px", 28, "border-radius:50%;flex:none;visibility:hidden")}${bone("44%", 32)}</div>` +
        `<div data-s="display:flex;justify-content:flex-end">${bone("52%", 38, `opacity:.6`)}</div>`) +
    `<div data-queue data-s="display:flex;flex-direction:column;gap:8px"></div>` +
    `<div aria-live="polite" data-step data-s="${recent.length ? "" : "margin-top:auto;"}text-align:center;color:var(--kit-sc-muted,#6b7280);font-size:13px">${esc(step.replace(/…$/, ""))}<span data-dot>.</span><span data-dot>.</span><span data-dot>.</span></div>` +
    `</div>` +
    // usable at once: what the visitor sends here is queued and goes out when the chat is live
    `<form data-compose data-s="margin:8px;min-height:56px;box-sizing:border-box;border:1px solid rgba(127,127,127,.25);border-radius:12px;display:flex;align-items:flex-end;gap:8px;padding:9px 8px 9px 12px">` +
    `<textarea data-input rows="1" aria-label="${esc(w.placeholder)}" placeholder="${esc(w.placeholder)}" data-s="flex:1;min-width:0;resize:none;border:0;outline:0;background:transparent;color:inherit;font:inherit;line-height:20px;max-height:100px;padding:8px 0;margin:0"></textarea>` +
    `<button type="submit" data-send aria-label="${esc(w.send)}" data-s="flex:none;width:36px;height:36px;border-radius:50%;border:0;padding:0;display:flex;align-items:center;justify-content:center;cursor:pointer;background:${esc(bg)};color:${esc(fg)}">${SEND_ICON}</button></form>`;
  cssom(el);
  const base: Partial<CSSStyleDeclaration> = {
    position: "fixed",
    zIndex: "2147482999",
    display: "flex",
    flexDirection: "column",
    boxSizing: "border-box",
    background: `var(--kit-sc-surface, ${surface()})`,
    color: `var(--kit-sc-text, ${surface() === "#ffffff" ? "#1f2328" : "#e6e8eb"})`,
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
  const form = el.querySelector<HTMLFormElement>("[data-compose]");
  const input = el.querySelector<HTMLTextAreaElement>("[data-input]");
  const send = () => {
    const text = input?.value.trim() ?? "";
    if (!text || !input) return;
    input.value = "";
    o.onSend?.(text);
    const queue = el.querySelector("[data-queue]");
    queue?.insertAdjacentHTML("beforeend", bubble({ me: true, text }, bg, fg, w.queued));
    if (queue) cssom(queue);
  };
  form?.addEventListener("submit", (e) => {
    e.preventDefault();
    send();
  });
  input?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  el.addEventListener("click", (e) => {
    if ((e.target as Element | null)?.closest?.("[data-retry]")) o.onRetry?.();
  });
  document.body.appendChild(el);
  // a mouse or keyboard visitor can type at once (touch screens: no keyboard popping up unasked)
  if (!matchMedia("(hover: none), (pointer: coarse)").matches) input?.focus({ preventScroll: true });
  return el;
}

/** The loading step moved on (the desk's script is there: resuming a stored conversation or starting a new one). */
export function skeletonStep(step: SkeletonStep, language?: string): void {
  const el = document.getElementById(SKELETON_ID);
  if (!el || el.hasAttribute("data-slow")) return;
  const text = stepText(words(language ?? document.documentElement.lang), step);
  const status = el.querySelector("[data-status]");
  if (status) status.textContent = text;
  const line = el.querySelector("[data-step]");
  if (line?.firstChild) line.firstChild.textContent = text.replace(/…$/, "");
}

/** What the visitor typed in the loading panel and has not sent (carried into the live chat's composer). */
export function skeletonDraft(): string {
  return document.getElementById(SKELETON_ID)?.querySelector<HTMLTextAreaElement>("[data-input]")?.value.trim() ?? "";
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
    `<div role="alert" data-s="margin:auto;display:flex;flex-direction:column;align-items:center;gap:14px;text-align:center;padding:0 12px">` +
    `<p data-s="margin:0">${esc(w.slow)}</p>` +
    `<button type="button" data-retry data-s="font:inherit;padding:8px 18px;border-radius:999px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer">${esc(w.retry)}</button>` +
    (email ? `<a data-email href="mailto:${esc(email)}" data-s="color:inherit">${esc(w.email)}</a>` : "") +
    `</div>`;
  cssom(body);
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
