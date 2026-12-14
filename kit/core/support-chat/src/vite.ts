/**
 * Vite plugin for static sites (no server render, `script-src 'self'`): the launcher at first paint without inline
 * code. On `vite build` it emits `/support-chat-early.js` (`earlyFile`) and adds its `<script src>` (`earlyTag`) to
 * <head> after the stylesheets, so the button paints with the first frame instead of when the app bundle runs.
 * Mount the chat as usual (`<SupportChat early="external" … />` or `mountSupportChatLazy`); it adopts the button.
 *
 *   import { supportChatEarly } from "@kit/support-chat/vite";
 *   plugins: [supportChatEarly({ label: "Chat with us", enabled: !staging })]
 *
 * `enabled: false` (a build without chat) adds nothing: a painted button with no chat behind it would be dead.
 * No dependency on Vite itself (structural types only).
 */
import { EARLY_FILE, type EarlyOptions, earlyFile, earlyTag } from "./early.ts";

/** For static builds without Vite: write `earlyFile()` to `<out>/${EARLY_FILE}`, put `earlyTag(options)` in <head>. */
export { EARLY_FILE, earlyFile, earlyOptions, earlyTag } from "./early.ts";

export interface SupportChatEarlyOptions extends EarlyOptions {
  /** Off = add nothing (builds that do not mount the chat). Default on. */
  enabled?: boolean;
}

interface EmitContext {
  emitFile(file: { type: "asset"; fileName: string; source: string }): string;
}

export function supportChatEarly({ enabled = true, ...options }: SupportChatEarlyOptions = {}) {
  return {
    name: "kit-support-chat-early",
    apply: "build" as const,
    generateBundle(this: EmitContext) {
      if (enabled) this.emitFile({ type: "asset", fileName: EARLY_FILE, source: earlyFile() });
    },
    transformIndexHtml: {
      order: "post" as const,
      handler(html: string) {
        if (!enabled) return html;
        const tag = earlyTag(options);
        return /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${tag}</head>`) : `${tag}${html}`;
      },
    },
  };
}
