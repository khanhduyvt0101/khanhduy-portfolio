/**
 * `<SupportChat />`: mount once in the root layout of every page that should offer chat. The launcher shows at first
 * paint: the server-rendered HTML carries a tiny inline script (`early.ts`) that draws the button while the page
 * streams in (last-known colour and spot, inline SVG, CSSOM styles), and the client paints it at mount where that
 * script did not run (client navigation, a CSP without inline scripts). The chat itself is never on the page's
 * critical path: the hosted SDK loads after the page's `load` event and an idle moment, or as soon as the visitor
 * reaches for the button, and takes the button over without a flicker. It re-identifies the visitor when `userId`
 * changes (sign-in merges their anonymous conversation; sign-out resets the chat).
 *
 *   <SupportChat endpoint={`${apiUrl}${SUPPORT_CHAT_PATH}`} userId={session?.user.id ?? null} />
 *
 * Render it on the server too (the endpoint is only read in the browser, so a server render may pass any non-empty
 * one): a component that returns null on the server ships no early script and the button waits for hydration.
 * A site whose CSP allows inline scripts only by nonce passes this response's nonce (`nonce={useNonce()}`).
 * A static site whose CSP allows no inline script at all (`script-src 'self'`) loads the early script as a file in
 * <head> (`earlyTag` / Vite plugin `supportChatEarly`) and passes `early="external"`: no inline script here.
 *   <button type="button" onClick={() => openSupportChat()}>Chat with us</button>
 */
import { createElement, useEffect, useMemo, useRef } from "react";
import { earlyOptions, earlyScript, nonceAttr } from "./early.ts";
import { mountSupportChatLazy } from "./lazy.ts";
import type { MountOptions, SupportChatController } from "./loader.ts";

export { openSupportChat } from "./lazy.ts";

export interface SupportChatProps extends MountOptions {
  /** The signed-in user's id, null when signed out, undefined when the page does not know. */
  userId?: string | null;
  /** This response's CSP nonce, for a script-src that allows inline scripts only by nonce (server render). */
  nonce?: string;
  /**
   * Who paints the button before the bundle runs: "inline" (default) = a tiny script in this component's server
   * HTML; "external" = the page's own `<script src="/support-chat-early.js">` in <head> (`earlyTag`, `supportChatEarly`).
   */
  early?: "inline" | "external";
}

export function SupportChat({ userId, nonce, early = "inline", ...options }: SupportChatProps) {
  const chat = useRef<SupportChatController | null>(null);
  const first = useRef(true);
  const on = !!(options.endpoint || (options.baseURL && options.inboxID));
  // Computed once: React never re-renders inner HTML it did not change, and hydration keeps the server's (browsers
  // hide nonces from scripts, so the client's copy may lack it; suppressHydrationWarning below).
  const html = useMemo(
    () =>
      on && early === "inline"
        ? `<script${nonceAttr(nonce)}>${earlyScript(earlyOptions(options.launcher))}</script>`
        : "",
    [on],
  );
  // Mount once per endpoint; options are read at mount. The SDK is fetched after load + idle.
  useEffect(() => {
    const lazy = mountSupportChatLazy(options);
    void lazy.controller.then((c) => {
      chat.current = c;
    });
    return () => {
      lazy.cancel();
      chat.current = null;
    };
  }, [options.endpoint, options.baseURL, options.inboxID]);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (userId !== undefined) void chat.current?.refresh();
  }, [userId]);
  if (!html) return null;
  // display: contents: the holder never takes part in the page's layout (the button is position: fixed).
  return createElement("div", {
    id: "kit-support-chat-early",
    style: { display: "contents" },
    suppressHydrationWarning: true,
    dangerouslySetInnerHTML: { __html: html },
  });
}
