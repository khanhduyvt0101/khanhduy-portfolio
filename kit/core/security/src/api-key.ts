// Issue random credentials and index their hashes.
/** Hash the entire case-sensitive credential for storage. */
export async function hashApiKey(key: string) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))).toHex();
}

/** Extract a lookup hint without authenticating the key. */
export function parseApiKey(key: string) {
  const match = /^([a-z0-9]+)_([a-z0-9]+)_([\w-]{8})[\w-]{35}$/.exec(key);
  if (!match) return null;
  const [, prefix = "", env = "", start] = match;
  return { prefix, env, lookup: `${prefix}_${env}_${start}` };
}

/** Return a one-time plaintext key and its storage fields. */
export async function newApiKey(prefix: string, env: string) {
  if (![prefix, env].every((part) => /^[a-z0-9]+$/.test(part))) throw new Error("invalid key label");
  const random = crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: "base64url", omitPadding: true });
  const key = `${prefix}_${env}_${random}`;
  return { key, lookup: key.slice(0, -35), hash: await hashApiKey(key) };
}
