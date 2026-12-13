/**
 * The desk's identity token: HS256 over the claims, signed with the inbox secret. WebCrypto only, so it runs in
 * Workers, Bun, Node 20+ and Deno. The secret never leaves the server.
 */
import type { ChatAttributes, ChatClaims } from "./contract.ts";

export interface ChatUser {
  /** The product's user id: the same id watch and the feedback service know. */
  id: string;
  email: string;
  name?: string | null;
}

const ATTRIBUTE_KEY = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_ATTRIBUTE_CHARS = 200;
const MAX_ATTRIBUTES = 40;

/** Drops anything that is not a short scalar under a snake_case key. */
export function cleanAttributes(attributes: ChatAttributes | undefined): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (Object.keys(out).length >= MAX_ATTRIBUTES) break;
    if (!ATTRIBUTE_KEY.test(key)) continue;
    if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "string" && value.trim() !== "") out[key] = value.trim().slice(0, MAX_ATTRIBUTE_CHARS);
  }
  return out;
}

/** First name for the desk (required by it): the name's first word, else the e-mail's local part. */
export function firstName(user: ChatUser): string {
  const fromName = user.name?.trim().split(/\s+/)[0];
  if (fromName) return fromName.slice(0, 100);
  return (user.email.split("@")[0] || "User").slice(0, 100);
}

/** Claims for a signed-in user, valid `ttlS` seconds (default one hour: the widget exchanges it on load). */
export function chatClaims(user: ChatUser, attributes?: ChatAttributes, nowMs = Date.now(), ttlS = 3600): ChatClaims {
  const name = user.name?.trim() ?? "";
  const rest = name.split(/\s+/).slice(1).join(" ");
  const attrs = cleanAttributes(attributes);
  return {
    external_user_id: user.id,
    email: user.email,
    first_name: firstName(user),
    ...(rest ? { last_name: rest.slice(0, 100) } : {}),
    exp: Math.floor(nowMs / 1000) + ttlS,
    ...(Object.keys(attrs).length > 0 ? { contact_custom_attributes: attrs } : {}),
  };
}

const enc = new TextEncoder();
const b64url = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const b64urlJson = (value: unknown): string => b64url(enc.encode(JSON.stringify(value)));

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

/** `header.payload.signature`, HS256. */
export async function signChatToken(secret: string, claims: ChatClaims): Promise<string> {
  if (!secret) throw new Error("support chat: empty inbox secret");
  const unsigned = `${b64urlJson({ alg: "HS256", typ: "JWT" })}.${b64urlJson(claims)}`;
  return `${unsigned}.${b64url(await hmac(secret, unsigned))}`;
}

/** The claims of a token signed with `secret`, or null (bad signature, wrong algorithm, expired). For tests. */
export async function verifyChatToken(secret: string, token: string, nowMs = Date.now()): Promise<ChatClaims | null> {
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) return null;
  if (b64url(await hmac(secret, `${h}.${p}`)) !== s) return null;
  const decode = (part: string) =>
    JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)),
      ),
    );
  if (decode(h).alg !== "HS256") return null;
  const claims = decode(p) as ChatClaims;
  return claims.exp * 1000 > nowMs ? claims : null;
}
