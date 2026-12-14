import { supportChatResponse } from "@kit/support-chat/server";
import { product } from "@khanhduy-portfolio/util/product";

/**
 * Live chat (kit support-chat) with the shared support desk, inbox `khanhduy-portfolio`. The desk's origin is allowed
 * in every page's CSP and Permissions-Policy (workers/app.ts, public/_headers; gate step `support-chat:csp`); the
 * chat itself is on in production only (the route answers `{ config: null }` elsewhere).
 */
export const SUPPORT_DESK_URL = "https://support.khanhduy.com";

/** Worker vars (`wrangler.jsonc` production) and the secret `LIBREDESK_INBOX_SECRET` (`wrangler secret put`). */
export interface SupportChatEnv {
  APP_ENV?: string;
  LIBREDESK_URL?: string;
  LIBREDESK_INBOX_ID?: string;
  LIBREDESK_INBOX_SECRET?: string;
}

/**
 * `GET /api/support/chat`: the chat config for the browser (anonymous visitors only: the site has no sign-in), with
 * the desk's session cookies re-issued on `.khanhduy.com` (400 days). Null for every other path.
 */
export function supportChat(
  request: Request,
  env: SupportChatEnv,
  onError?: (error: unknown, context: { code: string }) => void,
): Promise<Response | null> {
  return supportChatResponse(request, {
    url: env.LIBREDESK_URL,
    inboxId: env.LIBREDESK_INBOX_ID,
    secret: env.LIBREDESK_INBOX_SECRET,
    environment: env.APP_ENV,
    ownDomain: product.domain,
    user: () => null,
    onError,
  });
}
