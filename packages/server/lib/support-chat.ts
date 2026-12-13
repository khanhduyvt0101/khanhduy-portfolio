import { env } from "cloudflare:workers";
import { supportChatResponse } from "@kit/support-chat/server";
import { sessionUser } from "./session-user.ts";
import { captureException } from "./telemetry.ts";

/**
 * Live chat with the support desk (kit/core/support-chat): `GET /api/support/chat` answers the desk URL, the inbox
 * and, for a signed-in user, the identity JWT signed with the inbox secret, plus the plan and release the support
 * agent sees. It also re-issues the desk's chat cookies on the product's domain so an anonymous visitor keeps their
 * conversation. Production only; LIBREDESK_URL and LIBREDESK_INBOX_ID are production vars, LIBREDESK_INBOX_SECRET a
 * production secret. The sites mount `<SupportChat />`; nothing else in the product talks to the desk.
 */
export const supportChat = (request: Request) =>
  supportChatResponse(request, {
    url: env.LIBREDESK_URL,
    inboxId: env.LIBREDESK_INBOX_ID,
    secret: env.LIBREDESK_INBOX_SECRET,
    environment: env.APP_ENV,
    ownDomain: env.COOKIE_DOMAIN,
    user: async (r) => {
      const user = await sessionUser(r.headers);
      return user && { id: user.id, email: user.email, name: user.name };
    },
    attributes: async (r) => {
      const user = await sessionUser(r.headers);
      return { plan: user?.plan, release: env.APP_RELEASE };
    },
    onError: (error, context) => captureException(error, { tags: { where: "support_chat", code: context.code } }),
  });
