/**
 * The product API side of support chat: one function per runtime-neutral route (`Request` -> `Response | null`),
 * mounted once by the product (`app.use("*", ...)` in Hono, the fetch handler of a Worker or Bun.serve, or the Node
 * adapter). Products never call the desk themselves: they mount this and render `<SupportChat />` (or the loader).
 *
 *   GET SUPPORT_CHAT_PATH  -> ChatConfigResponse JSON (desk URL, inbox, the signed-in user's JWT or null)
 *
 * It re-issues the desk's chat cookies from the server (`Set-Cookie`, 400 days, `Domain=.<own domain>`): cookies
 * written by page scripts are capped at 7 days by Safari, so an anonymous visitor would lose their conversation
 * after a week away; cookies set by the site's own server are not.
 */
import { readTouches, touchProps } from "../../attribution/src/index.ts";
import {
  CHAT_COOKIE_DAYS,
  type ChatAttributes,
  type ChatConfig,
  type ChatConfigResponse,
  chatCookieName,
  SUPPORT_CHAT_PATH,
} from "./contract.ts";
import { type ChatUser, chatClaims, signChatToken } from "./token.ts";

export interface SupportChatOptions {
  /** LIBREDESK_URL (public). Unset or `none`: chat is off. */
  url: string | undefined;
  /** LIBREDESK_INBOX_ID (public). */
  inboxId: string | undefined;
  /** LIBREDESK_INBOX_SECRET (secret, production only). Unset: everyone chats anonymously, `onError` is told once. */
  secret: string | undefined;
  /** APP_ENV. Chat is on only in `production`, so tests and previews never open real conversations. */
  environment: string | undefined;
  /** Registrable domain of the product (`example.com`): the chat cookies are shared by its hosts. */
  ownDomain?: string;
  /** The signed-in user of this request, or null (anonymous: no JWT). */
  user: (request: Request) => ChatUser | null | Promise<ChatUser | null>;
  /**
   * Contact attributes the support agent sees (plan, release, ...), merged over the defaults: first touch
   * (`first_touch_channel`, `_medium`, `_campaign`, `_content`), `install_id` (the app install the account came
   * from, when the product passes it) and `platform: web`. No personal data or user-typed text.
   */
  attributes?: (request: Request, user: ChatUser) => ChatAttributes | Promise<ChatAttributes>;
  /** Fixed UI language; default: the desk detects the browser language. */
  language?: string;
  /** Token lifetime in seconds (default 3600). */
  ttlS?: number;
  onError?: (error: unknown, context: { code: string }) => void;
  now?: () => number;
}

const isOn = (o: SupportChatOptions): boolean =>
  o.environment === "production" && !!o.url && o.url !== "none" && !!o.inboxId;

const isLocalHost = (host: string): boolean =>
  host === "localhost" || host.endsWith(".localhost") || /^[\d.]+$/.test(host) || host.includes(":");

/** `.example.com` when the request host is the own domain or one of its subdomains, else undefined. */
export function chatCookieDomain(requestUrl: string, ownDomain?: string): string | undefined {
  if (!ownDomain) return undefined;
  const host = new URL(requestUrl).hostname;
  if (isLocalHost(host)) return undefined;
  const own = ownDomain.replace(/^\./, "").toLowerCase();
  return host === own || host.endsWith(`.${own}`) ? `.${own}` : undefined;
}

const TOKEN = /^[A-Za-z0-9._~+/=-]{8,400}$/;

/** `Set-Cookie` values re-issuing the desk's session and visitor cookies found on the request. */
export function chatCookies(cookieHeader: string | null, inboxId: string, domain: string | undefined, secure: boolean) {
  const out: string[] = [];
  const jar = new Map<string, string>();
  for (const part of (cookieHeader ?? "").split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0) jar.set(part.slice(0, i), part.slice(i + 1));
  }
  for (const type of ["session", "visitor"] as const) {
    const name = chatCookieName(type, inboxId);
    const raw = jar.get(name);
    if (!raw) continue;
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      continue;
    }
    if (!TOKEN.test(value)) continue;
    // Not HttpOnly: the desk's widget reads them in the page. SameSite=Lax like the widget writes them.
    out.push(
      `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${CHAT_COOKIE_DAYS * 86400}; SameSite=Lax` +
        (domain ? `; Domain=${domain}` : "") +
        (secure ? "; Secure" : ""),
    );
  }
  return out;
}

/** Defaults every product gets: where the user first came from. */
export function defaultAttributes(request: Request): ChatAttributes {
  const props = touchProps(readTouches(request.headers.get("cookie"))) as Record<string, unknown>;
  const pick = (k: string) => (typeof props[k] === "string" ? (props[k] as string) : undefined);
  return {
    first_touch_channel: pick("first_touch_channel"),
    first_touch_medium: pick("first_touch_medium"),
    first_touch_campaign: pick("first_touch_campaign"),
    first_touch_content: pick("first_touch_content"),
    platform: "web",
  };
}

let warnedNoSecret = false;

/** The chat config for this request, or null when chat is off. Anonymous users get `userJWT: null`. */
export async function chatConfig(request: Request, o: SupportChatOptions): Promise<ChatConfig | null> {
  if (!isOn(o)) return null;
  const base = { baseURL: (o.url as string).replace(/\/+$/, ""), inboxID: o.inboxId as string };
  const domain = chatCookieDomain(request.url, o.ownDomain);
  const extra = { ...(domain ? { cookieDomain: domain } : {}), ...(o.language ? { language: o.language } : {}) };
  let user: ChatUser | null = null;
  try {
    user = await o.user(request);
  } catch (error) {
    o.onError?.(error, { code: "user_lookup" });
  }
  if (!user) return { ...base, userJWT: null, ...extra };
  if (!o.secret) {
    if (!warnedNoSecret) o.onError?.(new Error("LIBREDESK_INBOX_SECRET is not set"), { code: "not_configured" });
    warnedNoSecret = true;
    return { ...base, userJWT: null, ...extra };
  }
  let attributes: ChatAttributes = defaultAttributes(request);
  try {
    if (o.attributes) attributes = { ...attributes, ...(await o.attributes(request, user)) };
  } catch (error) {
    o.onError?.(error, { code: "attributes" });
  }
  const claims = chatClaims(user, attributes, o.now?.() ?? Date.now(), o.ttlS);
  return { ...base, userJWT: await signChatToken(o.secret, claims), ...extra };
}

/** CORS for the product's own sites only (www, app on the same registrable domain), with credentials. */
function corsHeaders(request: Request, o: SupportChatOptions): Record<string, string> {
  const origin = request.headers.get("origin");
  if (!origin || !o.ownDomain) return {};
  let host: string;
  try {
    host = new URL(origin).hostname;
  } catch {
    return {};
  }
  const own = o.ownDomain.replace(/^\./, "").toLowerCase();
  const ok = host === own || host.endsWith(`.${own}`) || (o.environment !== "production" && isLocalHost(host));
  return ok
    ? { "access-control-allow-origin": origin, "access-control-allow-credentials": "true", vary: "Origin" }
    : {};
}

/** Answers `SUPPORT_CHAT_PATH`; null for any other request. */
export async function supportChatResponse(request: Request, o: SupportChatOptions): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== SUPPORT_CHAT_PATH) return null;
  const cors = corsHeaders(request, o);
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { ...cors, "access-control-allow-methods": "GET" },
    });
  }
  if (request.method !== "GET") return new Response("method not allowed", { status: 405, headers: { allow: "GET" } });
  let config: ChatConfig | null = null;
  try {
    config = await chatConfig(request, o);
  } catch (error) {
    o.onError?.(error, { code: "sign" });
  }
  const headers = new Headers({ "cache-control": "no-store", ...cors });
  let reset = false;
  if (config) {
    const secure = url.protocol === "https:";
    const cookie = request.headers.get("cookie");
    const marker = chatCookieName("session", config.inboxID).replace("libredesk-session", "kit-chat-identified");
    const attrs = `; Path=/; SameSite=Lax${config.cookieDomain ? `; Domain=${config.cookieDomain}` : ""}${secure ? "; Secure" : ""}`;
    const hadIdentity = new RegExp(`(?:^|;\\s*)${marker}=1(?:;|$)`).test(cookie ?? "");
    if (config.userJWT) {
      // Remembers that this browser's desk session belongs to a signed-in user (read back on sign-out).
      headers.append("set-cookie", `${marker}=1; HttpOnly; Max-Age=${CHAT_COOKIE_DAYS * 86400}${attrs}`);
    }
    if (!config.userJWT && hadIdentity) {
      // Signed out since the last visit: the desk session is the previous user's. Drop it, never show it to the
      // next person on this device. (An anonymous visitor never has the marker, so their session is kept.)
      reset = true;
      for (const type of ["session", "visitor"] as const) {
        headers.append("set-cookie", `${chatCookieName(type, config.inboxID)}=; Max-Age=0${attrs}`);
      }
      headers.append("set-cookie", `${marker}=; HttpOnly; Max-Age=0${attrs}`);
    } else {
      for (const c of chatCookies(cookie, config.inboxID, config.cookieDomain, secure)) headers.append("set-cookie", c);
    }
  }
  headers.set("content-type", "application/json");
  const body: ChatConfigResponse = reset ? { config, reset: true } : { config };
  return new Response(JSON.stringify(body), { status: 200, headers });
}
