// Purpose-separated authenticated encryption for stored strings.
const encode = (value: string) => new TextEncoder().encode(value);
async function derive(secret: string | undefined, purpose: string) {
  if (!secret || secret.length < 32) throw new Error("missing or short sealing secret");
  const material = await crypto.subtle.importKey("raw", encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encode(purpose) },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Bind ciphertext to a record and tag it with the key version. */
export async function seal(
  secret: string,
  purpose: string,
  plaintext: string,
  { binding, keyVersion = 1 }: { binding: string; keyVersion?: number },
) {
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) throw new Error("invalid key version");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const algorithm = { name: "AES-GCM", iv, additionalData: encode(binding) };
  const box = await crypto.subtle.encrypt(algorithm, await derive(secret, purpose), encode(plaintext));
  return `v${keyVersion}.${iv.toBase64()}.${new Uint8Array(box).toBase64()}`;
}

/** Authenticate and decrypt with the indicated version. */
export async function open(
  secrets: Record<number, string> | string,
  purpose: string,
  sealed: string,
  { binding }: { binding: string },
) {
  const [version, nonce, box, extra] = sealed.split(".");
  if (!version || !/^v[1-9]\d*$/.test(version) || nonce?.length !== 16 || !box || extra !== undefined)
    throw new Error("invalid seal");
  const secret = typeof secrets === "string" ? secrets : secrets[Number(version.slice(1))];
  const algorithm = { name: "AES-GCM", iv: Uint8Array.fromBase64(nonce), additionalData: encode(binding) };
  const plain = await crypto.subtle.decrypt(algorithm, await derive(secret, purpose), Uint8Array.fromBase64(box));
  return new TextDecoder().decode(plain);
}
