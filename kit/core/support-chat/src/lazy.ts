/**
 * Mount support chat without putting it on the page's critical path: the launcher is painted at once (`early.ts`:
 * inline SVG + CSSOM styles, last-known colour and spot, no network); nothing is fetched until the page's `load`
 * event and an idle moment (or the visitor reaches for the button); then this small stub loads the hosted chat SDK
 * from the desk (`/sdk/v1/chat.js`, see `sdk.ts`), which takes the button over and mounts the chat. The chat's UI ships with desk deploys, not product
 * releases; if the SDK does not load the page simply has no chat. Use this from static sites and frameworks without the React component:
 *
 *   import { mountSupportChatLazy } from "@kit/support-chat/lazy";
 *   mountSupportChatLazy({ endpoint: "/api/support/chat" });
 */
import type { ChatConfig, ChatConfigResponse } from "./contract.ts";
import { EARLY_KEY, earlyOptions, LAUNCHER_ID, paintEarly } from "./early.ts";
import type { MountOptions, OrcheSupportV1, SupportChatController } from "./loader.ts";

/** The hosted SDK's path on the desk (stable; `/sdk/v2/` would be a new stub). */
export const SDK_PATH = "/sdk/v1/chat.js";

/**
 * Loads the hosted chat SDK from the product's desk (its URL from the config route, or `baseURL`). Resolves null
 * when chat is off here or the SDK did not load (the page goes on without chat; nothing throws).
 */
export async function loadSdk(
  options: MountOptions,
  { timeoutMs = 15_000 }: { timeoutMs?: number } = {},
): Promise<(OrcheSupportV1 & { preread?: { config: ChatConfig | null; reset: boolean } }) | null> {
  const w = window as Window & { OrcheSupport?: OrcheSupportV1 };
  let preread: { config: ChatConfig | null; reset: boolean } | undefined;
  let base = options.baseURL && options.inboxID ? options.baseURL : null;
  if (!base && options.endpoint) {
    const doFetch = options.fetch ?? fetch.bind(globalThis);
    const res = await doFetch(options.endpoint, { credentials: "include", headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`support chat config: HTTP ${res.status}`);
    const body = (await res.json()) as ChatConfigResponse;
    preread = { config: body.config, reset: body.reset === true };
    base = body.config?.baseURL ?? null;
    if (!base) chatOff();
  }
  if (!base) return null;
  if (!w.OrcheSupport) {
    const src = new URL(SDK_PATH, base).href;
    const ok = await new Promise<boolean>((done) => {
      const el = document.createElement("script");
      el.src = src;
      el.async = true;
      el.crossOrigin = "anonymous";
      const t = setTimeout(() => done(false), timeoutMs);
      el.onload = () => {
        clearTimeout(t);
        done(true);
      };
      el.onerror = () => {
        clearTimeout(t);
        el.remove();
        done(false);
      };
      document.head.appendChild(el);
    });
    if (!ok || (w.OrcheSupport as OrcheSupportV1 | undefined)?.api !== 1) {
      console.warn("[support chat] the chat SDK did not load:", src);
      return null;
    }
  }
  const sdk = w.OrcheSupport as OrcheSupportV1;
  return preread ? { ...sdk, init: sdk.init, preread } : sdk;
}

/** Runs `fn` after the page's `load` event and an idle moment (no work on the page's critical path). */
export function afterLoadIdle(fn: () => void, idleMs = 2000): () => void {
  let cancel = () => {};
  const go = () => {
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number;
      cancelIdleCallback?: (h: number) => void;
    };
    if (w.requestIdleCallback) {
      const h = w.requestIdleCallback(fn, { timeout: idleMs });
      cancel = () => w.cancelIdleCallback?.(h);
    } else {
      const t = setTimeout(fn, 200);
      cancel = () => clearTimeout(t);
    }
  };
  if (document.readyState === "complete") go();
  else {
    window.addEventListener("load", go, { once: true });
    cancel = () => window.removeEventListener("load", go);
  }
  return () => cancel();
}

/** The config route said chat is off here: no early button next time, and none now. */
function chatOff() {
  try {
    window.localStorage.setItem(EARLY_KEY, JSON.stringify({ v: 1, off: true }));
  } catch {}
  removeEarly();
}

/** Removes the early button while the SDK has not taken it over (chat off, SDK failed, unmounted). */
function removeEarly() {
  const el = document.getElementById(LAUNCHER_ID);
  if (el?.hasAttribute("data-early")) el.remove();
}

/**
 * Paints the launcher now (first paint, from the last-known colour and spot), then mounts the chat after load +
 * idle, or at once when the visitor reaches for the button (pointer over, focus, touch, click: a click opens the chat
 * as soon as it mounts). Resolves the controller (null when unmounted first or the SDK failed).
 */
export function mountSupportChatLazy(options: MountOptions): {
  controller: Promise<SupportChatController | null>;
  refresh(): Promise<void>;
  cancel(): void;
} {
  let gone = false;
  let mounted: SupportChatController | null = null;
  let started = false;
  let prereadValid = true;
  let resolve!: (c: SupportChatController | null) => void;
  const controller = new Promise<SupportChatController | null>((r) => {
    resolve = r;
  });
  const early =
    options.endpoint || (options.baseURL && options.inboxID) ? paintEarly(earlyOptions(options.launcher)) : null;
  const start = () => {
    if (started || gone) return;
    started = true;
    stop();
    loadSdk(options).then(
      (sdk) => {
        if (gone || !sdk) {
          if (!gone) removeEarly();
          return resolve(null);
        }
        const { preread: initialRead, ...mountOptions } = options;
        const preread = prereadValid ? (sdk.preread ?? initialRead) : undefined;
        mounted = sdk.init(preread ? { ...mountOptions, preread } : mountOptions);
        resolve(mounted);
      },
      (error: unknown) => {
        console.warn("[support chat] not loaded:", error);
        removeEarly();
        resolve(null);
      },
    );
  };
  // The visitor reaches for the early button: load the chat now instead of waiting for idle.
  const reach = () => start();
  const reachEvents = ["pointerenter", "focus", "touchstart"] as const;
  for (const e of reachEvents) early?.addEventListener(e, reach, { passive: true, once: true });
  document.addEventListener("kit-support-chat:early-open", reach);
  const stop = afterLoadIdle(start, options.idleMs);
  // a click on the server-painted button before this ran
  if ((window as Window & { __kitSupportChatOpen?: boolean }).__kitSupportChatOpen) start();
  return {
    controller,
    async refresh() {
      // Discard the bootstrap response if the session changed while the hosted script was being loaded.
      prereadValid = false;
      await mounted?.refresh();
    },
    cancel() {
      gone = true;
      stop();
      document.removeEventListener("kit-support-chat:early-open", reach);
      for (const e of reachEvents) early?.removeEventListener(e, reach);
      if (!mounted) removeEarly();
      mounted?.destroy();
      mounted = null;
      resolve(null);
    },
  };
}

/**
 * Opens the chat from anywhere (a menu item, a Help button). Before the chat has mounted (the page is still
 * loading) the open is remembered and happens as soon as it mounts.
 */
export function openSupportChat(): Promise<boolean> {
  const w = window as Window & { __kitSupportChatOpen?: boolean; KitSupportChat?: { open(): Promise<boolean> } };
  if (w.KitSupportChat) return w.KitSupportChat.open();
  w.__kitSupportChatOpen = true;
  return Promise.resolve(true);
}
