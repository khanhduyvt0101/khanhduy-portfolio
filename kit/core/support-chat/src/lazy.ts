/**
 * Mount support chat without putting it on the page's critical path: nothing is fetched, parsed or run until the
 * page's `load` event and an idle moment; then this small stub loads the hosted chat SDK from the desk
 * (`/sdk/v1/chat.js`, see `sdk.ts`) and mounts the chat with it. The chat's UI ships with desk deploys, not product
 * releases; if the SDK does not load the page simply has no chat. Use this from static sites and frameworks without the React component:
 *
 *   import { mountSupportChatLazy } from "@kit/support-chat/lazy";
 *   mountSupportChatLazy({ endpoint: "/api/support/chat" });
 */
import type { ChatConfig, ChatConfigResponse } from "./contract.ts";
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

/** Mounts the chat after load + idle. Resolves the controller (null when unmounted first or the chunk failed). */
export function mountSupportChatLazy(options: MountOptions): {
  controller: Promise<SupportChatController | null>;
  cancel(): void;
} {
  let gone = false;
  let mounted: SupportChatController | null = null;
  let resolve!: (c: SupportChatController | null) => void;
  const controller = new Promise<SupportChatController | null>((r) => {
    resolve = r;
  });
  const stop = afterLoadIdle(() => {
    loadSdk(options).then(
      (sdk) => {
        if (gone || !sdk) return resolve(null);
        mounted = sdk.init(sdk.preread ? { ...options, preread: sdk.preread } : options);
        resolve(mounted);
      },
      (error: unknown) => {
        console.warn("[support chat] not loaded:", error);
        resolve(null);
      },
    );
  }, options.idleMs);
  return {
    controller,
    cancel() {
      gone = true;
      stop();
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
