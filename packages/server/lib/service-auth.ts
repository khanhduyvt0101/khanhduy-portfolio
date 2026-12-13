/**
 * Service calls: the product's own processes (the Discord bot) call `serviceProcedure`s of the router with the shared
 * SERVICE_TOKEN secret in a header, never with a user session. Unset secret = no service call is accepted.
 */
import { env } from "cloudflare:workers";

/** Same header name as the bot's `src/api.ts`. */
export const SERVICE_TOKEN_HEADER = "x-service-token";

/** True when the request carries the service token. Compares SHA-256 digests so the time does not leak a prefix. */
export async function isServiceCall(headers: Headers, secret = env.SERVICE_TOKEN): Promise<boolean> {
  const sent = headers.get(SERVICE_TOKEN_HEADER);
  if (!secret || !sent) return false;
  const digest = async (value: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  const [a, b] = await Promise.all([digest(sent), digest(secret)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}
