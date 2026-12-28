/**
 * Browser loader of support chat, framework-free: React (`react.tsx`), static sites and desktop webviews all use
 * this one file. Zero impact on the page: `mountSupportChat` only registers listeners; everything else waits until
 * the page has loaded and the main thread is idle (`load` + an idle callback, at most `startMs` after mounting):
 * then the config route is read and the launcher (`launcher.ts`: inline SVG + CSS, no network, placed in idle
 * slices so it never covers the site) appears. The desk's script is only prefetched into the cache on idle; it runs
 * (and creates the desk's frame) when the visitor reaches for the chat: pointer over / focus / press on the launcher,
 * or the first open. Exception: a visitor who already chatted (desk session cookie) and allows it (`consent()`)
 * gets the desk on idle, so replies show as an unread badge. A click opens at once: a skeleton panel stands in until
 * the desk's frame is ready. The desk's own bubble is always hidden; while open, the launcher is the close button
 * and Escape closes the chat.
 *
 *   const chat = mountSupportChat({ endpoint: `${apiUrl}${SUPPORT_CHAT_PATH}` });
 *   chat.open();            // from the product's own "Chat with us" button
 *   chat.refresh();         // after sign-in or sign-out (the JWT changes)
 *
 * Any element with `data-support-chat` opens the chat on click; `#support-chat` in the URL opens it on load.
 */
import {
  CHAT_COOKIE_DAYS,
  CHAT_OPENED_EVENT,
  CHAT_RESUME_PARAM,
  CHAT_RESUME_PATH,
  type ChatConfig,
  type ChatConfigResponse,
  chatCookieName,
} from "./contract.ts";
import { LAUNCHER_ID } from "./early.ts";
import { brandColors, createLauncher, idle, type Launcher, type LauncherOptions, saveEarly } from "./launcher.ts";
import {
  anchorFrame,
  DESK_FULLSCREEN_MAX,
  hideSkeleton,
  isFullscreen,
  pageBrand,
  panelStyled,
  type RecentMessage,
  SKELETON_ID,
  showSkeleton,
  skeletonDraft,
  skeletonStep,
  slowSkeleton,
  veilFrame,
} from "./panel.ts";

/** The last messages of the visitor's conversation on this site, per inbox (posted by the desk's frame). */
export const RECENT_KEY = "kit-support-chat:recent:";
interface RecentCache {
  signedIn: boolean;
  messages: RecentMessage[];
}

export type { Corner, LauncherOptions } from "./launcher.ts";

interface PreChatEmailCopy {
  label?: string;
  placeholder?: string;
  /** Plain text with optional `[Privacy](https://…)` links. */
  note?: string;
}

export interface MountOptions {
  /** The product API's `SUPPORT_CHAT_PATH` (absolute URL). Sends cookies; answers the config and the user's JWT. */
  endpoint?: string;
  /** Static sites without an API: the public desk URL and inbox (visitors chat anonymously). */
  baseURL?: string;
  inboxID?: string;
  language?: string;
  /** Guest email copy keyed by the exact configured chat language. Missing fields use inbox copy. */
  preChatEmailByLanguage?: Readonly<Record<string, PreChatEmailCopy>>;
  /** Show a confirmed email and let a guest edit it before starting a chat; default off. */
  editPreChatEmail?: boolean;
  /** Launcher corner, offset, colour, label, routes without it; `false`: no launcher while the chat is closed, the
   *  product's own Help or Support button opens the chat (`data-support-chat` or `openSupportChat()`); while open
   *  the close button still shows. */
  launcher?: LauncherOptions | false;
  /** The loading panel's header (default: the page's og:site_name / application-name and its touch or site icon). */
  name?: string;
  logo?: string;
  /** "Email us" in the loading panel when the chat does not come up (default: the page's first mailto: link). */
  email?: string;
  /** The loading panel turns into retry / email after this long without the desk ready (default 8000 ms). */
  slowMs?: number;
  /** False while the visitor has not allowed optional storage: the chat loads only when they open it. */
  consent?: () => boolean;
  /** Longest wait for an idle moment once the page has loaded (default 2000 ms). */
  idleMs?: number;
  /** Start at the latest this long after mounting even when the page's `load` event has not come (default 6000). */
  startMs?: number;
  fetch?: typeof fetch;
  /** The config the stub already read (remote SDK): not fetched again. */
  preread?: { config: ChatConfig | null; reset: boolean };
}

export interface SupportChatController {
  /** Loads the chat if needed and opens it. Resolves false when chat is off. */
  open(): Promise<boolean>;
  close(): void;
  /** Opens a closed chat, closes an open one (the launcher's click). */
  toggle(): Promise<boolean>;
  /** Re-reads the config: a new sign-in identifies the visitor (their anonymous conversation is kept), a sign-out
   *  resets the chat. */
  refresh(): Promise<void>;
  /** Removes the chat and every listener. */
  destroy(): void;
  /** Resolves true once the desk's widget is on the page, false when chat is off or failed to load. */
  readonly ready: Promise<boolean>;
}

/** Use only the requested language's own entry, never another language or a prototype member. */
export function preChatEmailForLanguage(options: MountOptions, language: string | undefined) {
  const copy = options.preChatEmailByLanguage;
  return language && copy && Object.hasOwn(copy, language) ? copy[language] : undefined;
}

interface DeskWidget {
  show(): void;
  hide(): void;
  setUser(jwt: string): void;
  logout(): void;
  destroy(): void;
  setLanguage?(code: string): void;
  onShow?(fn: () => void): void;
  onHide?(fn: () => void): void;
  onUnreadCountChange?(fn: (count: number) => void): void;
  isVisible?(): boolean;
}

/**
 * Shows the desk's chat, waiting for its frame: the desk's widget object exists as soon as its script ran, but it
 * builds the chat frame only after fetching its settings, and `show()` before that does nothing. So on a first open
 * (the script loaded by the click, e.g. without consent) `show()` is repeated until the widget says it is visible.
 * A widget without `isVisible` is trusted after one call. Resolves whether the chat is shown.
 */
export async function showWhenReady(
  widget: Pick<DeskWidget, "show" | "isVisible">,
  stop: () => boolean = () => false,
  { tries = 400, delayMs = 25 }: { tries?: number; delayMs?: number } = {},
): Promise<boolean> {
  for (let i = 0; i < tries && !stop(); i++) {
    widget.show();
    if (!widget.isVisible || widget.isVisible()) return true;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return !widget.isVisible || widget.isVisible();
}

declare global {
  interface Window {
    LibredeskSettings?: Record<string, unknown>;
    Libredesk?: unknown;
    KitSupportChat?: SupportChatController | undefined;
  }
}

const deskWidget = (): DeskWidget | null => {
  const w = window.Libredesk as DeskWidget | undefined;
  return w && typeof w === "object" && typeof w.show === "function" ? w : null;
};

const OPEN_ATTR = "data-support-chat";
const OPEN_HASH = "#support-chat";

const frameOf = (inboxID: string | undefined): HTMLElement | null =>
  (inboxID && document.getElementById(`support-chat-frame-${inboxID}`)) ||
  document.querySelector<HTMLElement>('iframe[id^="support-chat-frame-"], iframe[id^="libredesk-widget-"]');

function addLink(rel: string, href: string, extra: Record<string, string> = {}) {
  if (document.head.querySelector(`link[rel="${rel}"][href="${href}"]`)) return;
  const link = document.createElement("link");
  link.rel = rel;
  link.href = href;
  for (const [k, v] of Object.entries(extra)) link.setAttribute(k, v);
  document.head.appendChild(link);
}

/**
 * Takes the "Continue the chat" token out of the address bar (reply emails link to `/?lc_resume=<token>#support-chat`),
 * so it is not bookmarked or shared. Null when the page was not opened from such a link.
 */
export function takeResumeToken(): string | null {
  try {
    const url = new URL(location.href);
    const token = url.searchParams.get(CHAT_RESUME_PARAM);
    if (!token) return null;
    url.searchParams.delete(CHAT_RESUME_PARAM);
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
    return token.slice(0, 400);
  } catch {
    return null;
  }
}

export function mountSupportChat(options: MountOptions): SupportChatController {
  const doFetch = options.fetch ?? fetch.bind(globalThis);
  const resumeToken = takeResumeToken();
  let resumed: Promise<void> | null = null;
  /**
   * Opened from a reply email: the desk trades the link's token for the chat session of that conversation, written
   * as the desk's cookies before its script runs, so an anonymous visitor gets their conversation back on any
   * browser. Signed-in users (a JWT) keep their own session: the link never signs anyone in.
   */
  function resume(c: ChatConfig): Promise<void> {
    resumed ??= (async () => {
      if (!resumeToken || c.userJWT) return;
      try {
        const res = await doFetch(`${c.baseURL}${CHAT_RESUME_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: resumeToken }),
        });
        if (!res.ok) return;
        const body = (await res.json()) as { session?: string; inbox_id?: string; visitor?: boolean };
        if (!body.session || body.inbox_id !== c.inboxID || !/^[\w-]{20,200}$/.test(body.session)) return;
        const attrs =
          `; Path=/; Max-Age=${CHAT_COOKIE_DAYS * 86400}; SameSite=Lax` +
          (c.cookieDomain ? `; Domain=${c.cookieDomain}` : "") +
          (location.protocol === "https:" ? "; Secure" : "");
        // biome-ignore lint/suspicious/noDocumentCookie: the desk's script reads these page cookies (Cookie Store API is not in every browser)
        document.cookie = `${chatCookieName("session", c.inboxID)}=${body.session}${attrs}`;
        // the visitor token lets the desk merge this conversation into their account when they sign in later
        // biome-ignore lint/suspicious/noDocumentCookie: as above
        if (body.visitor) document.cookie = `${chatCookieName("visitor", c.inboxID)}=${body.session}${attrs}`;
      } catch {
        // an expired or broken link opens the chat as it is
      }
    })();
    return resumed;
  }
  let config: ChatConfig | null = null;
  let jwt: string | null = null;
  let loading: Promise<boolean> | null = null;
  let preread = options.preread;
  let firstRead: Promise<{ config: ChatConfig | null; reset: boolean } | null> | null = null;
  let identityRevision = 0;
  let destroyed = false;
  let script: HTMLScriptElement | null = null;
  /** The desk's frame said it finished loading (its `WIDGET_LOADED` message). */
  let deskReady = false;
  /** The page refused the loading panel's styles: no panel, the desk's frame shows as soon as it exists. */
  let bareOpen = false;
  /** The desk's app said it is running (`VUE_APP_READY`): shown at the slow timeout even without WIDGET_LOADED. */
  let appReady = false;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  /** Messages the visitor sent in the loading panel, delivered to the desk's frame once it is ready. */
  let queued: string[] = [];
  let composeTimer: ReturnType<typeof setInterval> | undefined;
  /** Bumped by close(): an open() still loading must not show the chat after the user closed it. */
  let openSeq = 0;
  let resolveReady!: (ok: boolean) => void;
  const ready = new Promise<boolean>((r) => {
    resolveReady = r;
  });
  const launcherOptions: LauncherOptions = options.launcher === false ? {} : (options.launcher ?? {});
  const label = launcherOptions.label ?? "Chat with us";
  const closeLabel = launcherOptions.closeLabel ?? "Close chat";

  async function readConfig(): Promise<{ config: ChatConfig | null; reset: boolean }> {
    if (!options.endpoint) {
      const ok = options.baseURL && options.inboxID;
      return {
        config: ok ? { baseURL: options.baseURL as string, inboxID: options.inboxID as string, userJWT: null } : null,
        reset: false,
      };
    }
    const res = await doFetch(options.endpoint, { credentials: "include", headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`support chat config: HTTP ${res.status}`);
    const body = (await res.json()) as ChatConfigResponse;
    return { config: body.config, reset: body.reset === true };
  }

  /** The first config read (after the page loaded), shared by the launcher check, the preconnect and the load. */
  function earlyConfig() {
    firstRead ??= (preread ? Promise.resolve(preread) : readConfig()).then(
      (read) => {
        if (read.config) {
          const origin = new URL(read.config.baseURL).origin;
          addLink("preconnect", origin, { crossorigin: "" });
          addLink("dns-prefetch", origin);
        }
        return read;
      },
      () => null,
    );
    return firstRead;
  }

  function waitForWidget(): Promise<DeskWidget | null> {
    return new Promise((resolve) => {
      let tries = 0;
      const tick = () => {
        const w = deskWidget();
        if (w) resolve(w);
        else if (tries++ > 400 || destroyed) resolve(null);
        else setTimeout(tick, 25);
      };
      tick();
    });
  }

  /** Fetches the desk's script into the browser cache without running it (no desk cookies before consent). */
  let prefetched = false;
  async function prefetch() {
    if (prefetched || destroyed) return;
    prefetched = true;
    const read = await earlyConfig();
    if (!read?.config) return;
    addLink("prefetch", `${read.config.baseURL}/widget.js`, { as: "script" });
    // Warm the chat frame's page too (the browser keeps a prefetched document a few minutes), so an open soon after
    // shows the chat sooner. No script runs and no desk cookie is set before the visitor opens the chat.
    addLink(
      "prefetch",
      `${read.config.baseURL}/widget?inbox_id=${encodeURIComponent(read.config.inboxID)}&parent_origin=${encodeURIComponent(location.origin)}`,
      {
        as: "document",
      },
    );
  }

  function load(): Promise<boolean> {
    if (loading) return loading;
    loading = (async () => {
      try {
        for (;;) {
          const revision = identityRevision;
          const read = (await earlyConfig()) ?? (await readConfig());
          if (destroyed) return false;
          if (revision !== identityRevision) continue;
          config = read.config;
          if (!config) return false;
          if (read.reset) forgetRecent(); // a signed-out browser: the previous person's messages go
          await resume(config);
          if (destroyed) return false;
          if (revision === identityRevision) break;
        }
        jwt = config.userJWT;
        const language = options.language ?? config.language;
        const preChatEmailCopy = preChatEmailForLanguage(options, language);
        window.LibredeskSettings = {
          baseURL: config.baseURL,
          inboxID: config.inboxID,
          ...(config.userJWT ? { userJWT: config.userJWT } : {}),
          ...(config.cookieDomain ? { cookieDomain: config.cookieDomain } : {}),
          ...(language ? { language } : {}),
          ...(preChatEmailCopy ? { preChatEmailCopy } : {}),
          ...(options.editPreChatEmail === true ? { editPreChatEmail: true } : {}),
          hideLauncher: true,
          // Accessible name of the chat frame (the desk build shows no vendor name anywhere).
          title: launcherOptions.label || "Chat",
        };
        const previous = window.Libredesk as { constructor?: new (s: unknown) => unknown } | undefined;
        deskReady = false;
        if (
          (window as Window & { __libredeskWidgetLoaded?: boolean }).__libredeskWidgetLoaded &&
          previous?.constructor
        ) {
          // The desk's script runs once per page: after a remount (React strict mode, a route that unmounted the
          // chat) make a new widget from the class of the previous one instead of loading the script again.
          window.Libredesk = new previous.constructor(window.LibredeskSettings);
        } else {
          script = document.createElement("script");
          script.src = `${config.baseURL}/widget.js`;
          script.async = true;
          const loaded = new Promise<boolean>((resolve) => {
            (script as HTMLScriptElement).onload = () => resolve(true);
            (script as HTMLScriptElement).onerror = () => resolve(false);
          });
          document.head.appendChild(script);
          if (!(await loaded)) return false;
        }
        const w = await waitForWidget();
        if (!w) return false;
        w.onShow?.(() => {
          markOpened();
          launcher?.setOpen(true);
          placePanel();
        });
        w.onHide?.(() => {
          isOpen = false;
          const hadFocus = document.activeElement === frameOf(config?.inboxID);
          hideSkeleton();
          launcher?.setOpen(false);
          stopWatchingFrame();
          // Closed from inside the chat (its header button or Escape): keyboard focus goes back to the launcher.
          if (hadFocus) launcher?.element.focus();
        });
        w.onUnreadCountChange?.((count) => launcher?.setUnread(count));
        return true;
      } catch (error) {
        console.warn("[support chat] not loaded:", error);
        return false;
      }
    })();
    void loading.then(resolveReady);
    return loading;
  }

  // The open panel: above the launcher (desktop), or full screen with its own close button (phones).
  let frameWatch: MutationObserver | null = null;
  function stopWatchingFrame() {
    frameWatch?.disconnect();
    frameWatch = null;
  }
  function placePanel() {
    const frame = frameOf(config?.inboxID);
    if (!frame || !launcher?.open) return;
    launcher.setControls(frame.id || null);
    const full = isFullscreen(frame);
    launcher.setOpen(true, full);
    const a = launcher.anchor();
    if (!full && a) anchorFrame(frame, a);
    veilFrame(frame, deskReady || bareOpen);
    if (!frameWatch && typeof MutationObserver === "function") {
      // The desk re-lays its frame out on resize, expand and collapse: keep it above the launcher.
      frameWatch = new MutationObserver(() => placePanel());
      frameWatch.observe(frame, { attributes: true, attributeFilter: ["style"] });
    }
    if (deskReady) reveal();
  }

  const recentKey = () => {
    const inbox = config?.inboxID ?? options.inboxID;
    return inbox ? `${RECENT_KEY}${inbox}` : null;
  };
  /** The cached conversation, only for the same visitor (desk session cookie, same signed-in state). */
  function cachedRecent(): RecentMessage[] {
    const key = recentKey();
    if (!key || !chatted()) return [];
    try {
      const c = JSON.parse(window.localStorage.getItem(key) || "null") as RecentCache | null;
      if (!c || !Array.isArray(c.messages)) return [];
      if (config && c.signedIn !== !!config.userJWT) return [];
      return c.messages.filter((m) => m && typeof m.text === "string").slice(-6);
    } catch {
      return [];
    }
  }
  function forgetRecent() {
    for (const key of [recentKey()]) {
      try {
        if (key) window.localStorage.removeItem(key);
      } catch {}
    }
  }

  /** What the visitor wrote in the loading panel goes to the desk's chat (acknowledged; retried briefly). */
  function deliverCompose() {
    const draft = skeletonDraft();
    if (!queued.length && !draft) return;
    const frame = frameOf(config?.inboxID) as HTMLIFrameElement | null;
    const target = config ? new URL(config.baseURL).origin : null;
    if (!frame?.contentWindow || !target) return;
    const message = { type: "KIT_COMPOSE", queued: queued.slice(), draft };
    queued = [];
    let tries = 0;
    clearInterval(composeTimer);
    const post = () => {
      if (++tries > 10) clearInterval(composeTimer);
      else frame.contentWindow?.postMessage(message, target);
    };
    composeTimer = setInterval(post, 400);
    post();
  }

  /** The desk is ready: its frame fades in (150 ms) as the loading panel fades out. */
  function reveal() {
    clearTimeout(slowTimer);
    const frame = frameOf(config?.inboxID);
    if (frame) veilFrame(frame, true);
    deliverCompose();
    hideSkeleton(true);
    focusDesk();
  }

  const onMessage = (event: MessageEvent) => {
    if (!config || event.origin !== new URL(config.baseURL).origin) return;
    const type = (event.data as { type?: unknown } | null)?.type;
    if (type === "KIT_COMPOSE_OK") clearInterval(composeTimer);
    if (type === "KIT_RECENT") {
      const messages = (event.data as { messages?: unknown }).messages;
      const key = recentKey();
      if (key && Array.isArray(messages))
        try {
          const clean = messages
            .filter((m): m is RecentMessage => !!m && typeof (m as RecentMessage).text === "string")
            .slice(-6)
            .map((m) => ({ me: !!m.me, text: m.text.slice(0, 300) }));
          window.localStorage.setItem(key, JSON.stringify({ signedIn: !!jwt, messages: clean } satisfies RecentCache));
        } catch {}
      return;
    }
    if (type === "WIDGET_LOADED" || type === "VUE_APP_READY") {
      if (type === "WIDGET_LOADED") deskReady = true;
      else appReady = true;
      if (deskReady && deskWidget()?.isVisible?.() !== false) reveal();
    }
  };

  /** `CHAT_OPENED_EVENT` once per open (the desk's own show after our open is the same open). */
  let isOpen = false;
  function markOpened() {
    if (isOpen || destroyed) return;
    isOpen = true;
    try {
      window.dispatchEvent(new CustomEvent(CHAT_OPENED_EVENT, { detail: { returning: chatted() } }));
    } catch {
      // A listener's error must not break the chat.
    }
  }

  async function open(): Promise<boolean> {
    markOpened();
    const seq = ++openSeq;
    const still = () => seq === openSeq && !destroyed;
    start(); // opened before the idle start (a Help button, #support-chat): start now
    showLauncher();
    // Phones: the desk's panel fills the screen and has its own close button, so the launcher hides.
    if (launcher && !launcher.open) launcher.setOpen(true, window.innerWidth <= DESK_FULLSCREEN_MAX);
    if (!deskReady) {
      loadingPanel();
      clearTimeout(slowTimer);
      slowTimer = setTimeout(() => {
        if (!still() || deskReady || !document.getElementById(SKELETON_ID)) return;
        // The desk's app runs but never said its frame loaded (an older desk build): show it rather than nothing.
        if (appReady && frameOf(config?.inboxID)) reveal();
        else slowSkeleton(language());
      }, options.slowMs ?? 8000);
    }
    const ok = await load();
    if (!ok) loading = null; // a failed load is tried again on the next open (the retry button)
    if (!still()) return false;
    // connected to the desk: resuming the visitor's stored conversation, or starting a new one
    if (ok && !deskReady) skeletonStep(chatted() ? "resume" : "fresh", language());
    const w = ok ? deskWidget() : null;
    if (!w) return false; // the loading panel stays: its slow state offers retry / email
    const shown = await showWhenReady(w, () => !still());
    if (!still()) return false;
    if (!shown) return false;
    launcher?.setOpen(true);
    placePanel();
    if (deskReady) focusDesk();
    return true;
  }

  /**
   * Focus goes into the desk's frame (its email step or composer): WebKit ignores `autofocus` inside a cross-origin
   * frame, so the host focuses the frame element (in the tap's user activation where it is still running) and asks
   * the desk to focus its first field. Not while the visitor types in our loading panel.
   */
  function focusDesk() {
    const frame = frameOf(config?.inboxID) as HTMLIFrameElement | null;
    const target = config ? new URL(config.baseURL).origin : null;
    if (!frame?.contentWindow || !target) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== frame && !active.closest?.("#kit-support-chat-launcher"))
      return;
    try {
      frame.focus({ preventScroll: true });
    } catch {}
    frame.contentWindow.postMessage({ type: "KIT_FOCUS" }, target);
  }

  const language = () => options.language ?? config?.language ?? document.documentElement.lang;
  function loadingPanel() {
    const brand = pageBrand();
    const colors = brandColors(launcherOptions);
    const panel = showSkeleton({
      anchor: launcher?.anchor() ?? null,
      color: launcher?.color() ?? colors.bg,
      textColor: colors.fg,
      label,
      closeLabel,
      name: options.name ?? brand.name,
      logo: options.logo ?? brand.logo,
      language: language(),
      email:
        options.email ??
        (document.querySelector<HTMLAnchorElement>('a[href^="mailto:"]')?.href.slice(7).split("?")[0] || null),
      onClose: () => close(),
      onRetry: () => retry(),
      step: "connecting",
      recent: cachedRecent(),
      onSend: (text) => {
        queued.push(text);
        if (deskReady) deliverCompose();
      },
    });
    // never raw markup on a page (a strict CSP, an old browser): drop the panel, show the desk's own frame instead
    if (!panelStyled(panel)) {
      panel.remove();
      bareOpen = true;
      const frame = frameOf(config?.inboxID);
      if (frame) veilFrame(frame, true);
    }
  }

  /** The retry button: reload the desk's frame (or its script, when that failed) and open again. */
  function retry() {
    const frame = frameOf(config?.inboxID) as HTMLIFrameElement | null;
    if (frame?.src && !deskReady) {
      const src = frame.src;
      frame.src = src;
    }
    void open();
  }

  function close() {
    isOpen = false;
    openSeq++;
    clearTimeout(slowTimer);
    hideSkeleton();
    stopWatchingFrame();
    const w = deskWidget();
    if (w && w.isVisible?.() !== false) w.hide();
    launcher?.setOpen(false);
  }

  async function toggle(): Promise<boolean> {
    if (launcher?.open) {
      close();
      launcher.element.focus();
      return false;
    }
    return open();
  }

  async function refresh(): Promise<void> {
    // The launcher or lazy stub may already have read the preceding session's config.
    const revision = ++identityRevision;
    preread = undefined;
    firstRead = null;
    if (!loading) return;
    if (!(await loading)) return;
    const read = await readConfig().catch(() => null);
    if (!read?.config || destroyed || revision !== identityRevision) return;
    const w = deskWidget();
    if (!w) return;
    const next = read.config.userJWT;
    if (next && next !== jwt)
      w.setUser(next); // signed in: the desk merges the anonymous conversation into the user
    else if (!next && (jwt || read.reset)) {
      w.logout(); // signed out: never show their chat to the next person
      forgetRecent();
    }
    jwt = next;
    config = read.config;
  }

  const onClick = (event: MouseEvent) => {
    const target = (event.target as Element | null)?.closest?.(`[${OPEN_ATTR}]`);
    if (!target) return;
    event.preventDefault();
    void open();
  };
  const onHash = () => {
    if (location.hash === OPEN_HASH) void open();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || !launcher?.open) return;
    close();
    launcher.element.focus();
  };

  let launcher: Launcher | null = null;
  /** The config route said chat is off here. */
  let settledOff = false;
  const isDesk = (el: Element) =>
    !!el.closest('[id^="libredesk-"], [id^="support-chat-frame-"], #kit-support-chat-skeleton');
  const showLauncher = () => {
    if (launcher || destroyed || !document.body) return;
    if (settledOff) return;
    if (!options.endpoint && !(options.baseURL && options.inboxID)) return;
    launcher = createLauncher(
      launcherOptions,
      {
        toggle: () => void toggle(),
        intent: (kind) => {
          // The visitor reaches for the chat: mouse down = a click follows, load now; pointer over / focus / touch:
          // load with consent (the desk's frame is ready when they click), else only fetch the script.
          if (kind === "press" || allowed()) void load();
          else void prefetch();
        },
      },
      isDesk,
      options.launcher === false,
    );
  };

  const allowed = () => (options.consent ? options.consent() : true);
  /** The visitor already chatted here (the desk's session cookie): load the desk on idle to show their replies. */
  const chatted = () => /(?:^|;\s*)libredesk-session-/.test(document.cookie);
  let started = false;
  let cancelStart: (() => void) | null = null;
  let startTimer: ReturnType<typeof setTimeout> | undefined;
  /** After load + idle: config read, launcher, desk prefetch. Runs once. */
  function start() {
    if (started || destroyed) return;
    started = true;
    cancelStart?.();
    clearTimeout(startTimer);
    window.removeEventListener("load", onLoad);
    if (!options.endpoint && !(options.baseURL && options.inboxID)) return;
    void earlyConfig().then((read) => {
      if (destroyed) return;
      // Chat off (no desk for this product or environment, or the route failed): no launcher.
      if (!read?.config) {
        settledOff = read !== null;
        // no early button next time either (the stub's first paint)
        if (settledOff) saveEarly({ off: true });
        const early = document.getElementById(LAUNCHER_ID);
        if (early?.hasAttribute("data-early")) early.remove();
        launcher?.destroy();
        launcher = null;
        return;
      }
      showLauncher();
      idle(() => {
        if (destroyed || loading) return;
        if (allowed() && chatted()) void load();
        else void prefetch();
      }, idleMs);
    });
  }
  const idleMs = options.idleMs ?? 2000;
  const onLoad = () => {
    cancelStart = idle(() => start(), idleMs);
  };

  // A click on the stub's first-paint button (early.ts) before this took it over.
  const onEarlyOpen = () => {
    (window as Window & { __kitSupportChatOpen?: boolean }).__kitSupportChatOpen = false;
    void open();
  };
  // Nothing before the page has loaded: listeners only.
  document.addEventListener("kit-support-chat:early-open", onEarlyOpen);
  document.addEventListener("click", onClick);
  document.addEventListener("keydown", onKey);
  window.addEventListener("message", onMessage);
  window.addEventListener("hashchange", onHash);
  if (document.readyState === "complete") onLoad();
  else window.addEventListener("load", onLoad, { once: true });
  startTimer = setTimeout(() => {
    if (!started) cancelStart ??= idle(() => start(), idleMs);
  }, options.startMs ?? 6000);
  if (location.hash === OPEN_HASH || resumeToken) void open();
  const pending = window as Window & { __kitSupportChatOpen?: boolean };
  if (pending.__kitSupportChatOpen) {
    pending.__kitSupportChatOpen = false;
    void open();
  }

  const controller: SupportChatController = {
    open,
    close,
    toggle,
    refresh,
    destroy() {
      destroyed = true;
      openSeq++;
      document.removeEventListener("kit-support-chat:early-open", onEarlyOpen);
      clearInterval(composeTimer);
      document.removeEventListener("click", onClick);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("message", onMessage);
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("load", onLoad);
      cancelStart?.();
      clearTimeout(startTimer);
      stopWatchingFrame();
      hideSkeleton();
      launcher?.destroy();
      deskWidget()?.destroy();
      script?.remove();
      if (window.KitSupportChat === controller) window.KitSupportChat = undefined;
      resolveReady(false);
    },
    ready,
  };
  window.KitSupportChat = controller;
  return controller;
}

/** Opens the mounted chat from anywhere (a menu item, a help link). False when no chat is mounted or it is off. */
export function openSupportChat(): Promise<boolean> {
  return window.KitSupportChat ? window.KitSupportChat.open() : Promise.resolve(false);
}

/** The hosted SDK's global (`/sdk/v1/chat.js` on the desk): stable API v1, called by the Kit stub (`lazy.ts`). */
export interface OrcheSupportV1 {
  api: 1;
  version: string;
  init(options: MountOptions): SupportChatController;
}
