/**
 * The hosted chat SDK: built by the desk's install (the platform repo) from this Kit module and served as
 * `<desk URL>/sdk/v1/chat.js`. Products load it through the stub in `lazy.ts`
 * (`<SupportChat>` / `mountSupportChatLazy`), so launcher, panel, loading, drag and colour changes ship with a desk
 * deploy, not a product release. API v1 (`window.OrcheSupport.init(options)`) stays compatible; a breaking change is
 * `/sdk/v2/` with a new stub.
 */
import { mountSupportChat, type OrcheSupportV1 } from "./loader.ts";

declare const __ORCHE_SDK_VERSION__: string | undefined;

const w = window as Window & { OrcheSupport?: OrcheSupportV1 };
w.OrcheSupport ??= {
  api: 1,
  version: typeof __ORCHE_SDK_VERSION__ === "string" ? __ORCHE_SDK_VERSION__ : "dev",
  init: (options) => mountSupportChat(options),
};
