/**
 * SUPPORT CHAT contract: live chat with the support desk (a Libredesk live chat inbox per product) on the product's
 * websites (desktop and mobile browsers). Dependency-free: shared by the product API (`server.ts`), the browser
 * loader (`loader.ts`) and the React component (`react.tsx`). Native apps keep their in-app feedback instead.
 */

/** `GET`: the chat config for this browser or app (`ChatConfig` JSON); re-persists the chat cookies. */
export const SUPPORT_CHAT_PATH = "/api/support/chat";

/** What the loader needs. Every value is public except `userJWT`, which belongs to the signed-in user only. */
export interface ChatConfig {
  /** The desk's origin, e.g. `https://support.example.com`. */
  baseURL: string;
  /** Inbox UUID of this product. */
  inboxID: string;
  /** Signed identity of the signed-in user (HS256, inbox secret); null for anonymous visitors. */
  userJWT: string | null;
  /** `.example.com`: the chat cookies are shared by www, app and api hosts of the product. Absent on localhost. */
  cookieDomain?: string;
  /** UI language when the inbox auto-detects, e.g. `de`. */
  language?: string;
}

/** Answer of `SUPPORT_CHAT_PATH`: `config` null = chat is off here (not configured, or not production). */
export interface ChatConfigResponse {
  config: ChatConfig | null;
  /** The previous signed-in user signed out: the page must drop the desk session it still holds. */
  reset?: true;
}

/** Libredesk's own cookie names (widget.js `getCookieName`): the session and the anonymous visitor token. */
export const chatCookieName = (type: "session" | "visitor", inboxId: string): string => `libredesk-${type}-${inboxId}`;

/** Query parameter of the "Continue the chat" link in a reply email (a signed, short-lived token of one conversation). */
export const CHAT_RESUME_PARAM = "lc_resume";

/** Desk path that trades that token for the conversation's chat session (`POST {token}` -> `{ inbox_id, session }`). */
export const CHAT_RESUME_PATH = "/_responder/resume";

/**
 * DOM event fired on `window` each time the chat opens (launcher, `openSupportChat()`, `#support-chat`, a reply-email
 * link, the desk's own controls); detail `{ returning }` = the visitor already had a conversation on this browser.
 * The kit's browser telemetry (`@kit/watch/kit/browser` `initKit`) sends it as `support_chat_opened`.
 */
export const CHAT_OPENED_EVENT = "kit-support-chat:opened";

/** Chat cookies are re-issued by the product API for this long (browsers cap at 400 days). */
export const CHAT_COOKIE_DAYS = 400;

/** Identity claims of the desk's JWT (docs: Live Chat > Identity verification). */
export interface ChatClaims {
  external_user_id: string;
  email: string;
  first_name: string;
  last_name?: string;
  exp: number;
  contact_custom_attributes?: Record<string, string | number | boolean>;
}

/** Values allowed as contact attributes: short scalars only (no objects, no free text from the user). */
export type ChatAttributes = Record<string, string | number | boolean | null | undefined>;

/** Upload limits the chat UI shows before a file is sent (the desk enforces its own). */
export const CHAT_LIMITS = {
  imageLongEdgePx: 2048,
  imageQuality: 0.8,
  voiceMaxSeconds: 300,
  videoMaxBytes: 100 * 1024 * 1024,
  fileMaxBytes: 25 * 1024 * 1024,
} as const;
