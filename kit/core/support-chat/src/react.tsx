/**
 * `<SupportChat />`: mount once in the root layout of every page that should offer chat. It renders nothing itself
 * (the launcher is fixed-position) and is never on the page's critical path: the loader is a separate chunk
 * (dynamic `import()`), fetched only after the page's `load` event and an idle moment, and the component never
 * suspends or delays anything. It re-identifies the visitor when `userId` changes (sign-in merges their anonymous
 * conversation; sign-out resets the chat).
 *
 *   <SupportChat endpoint={`${apiUrl}${SUPPORT_CHAT_PATH}`} userId={session?.user.id ?? null} />
 *   <button type="button" onClick={() => openSupportChat()}>Chat with us</button>
 */
import { useEffect, useRef } from "react";
import { mountSupportChatLazy } from "./lazy.ts";
import type { MountOptions, SupportChatController } from "./loader.ts";

export { openSupportChat } from "./lazy.ts";

export interface SupportChatProps extends MountOptions {
  /** The signed-in user's id, null when signed out, undefined when the page does not know. */
  userId?: string | null;
}

export function SupportChat({ userId, ...options }: SupportChatProps) {
  const chat = useRef<SupportChatController | null>(null);
  const first = useRef(true);
  // Mount once per endpoint; options are read at mount. The loader chunk is fetched after load + idle.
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
  return null;
}
