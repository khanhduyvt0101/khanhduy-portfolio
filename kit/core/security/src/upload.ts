// Identify allowed upload formats by their binary signatures.
const formats = {
  png: ["image/png", (s: string) => s.startsWith("\x89PNG\r\n\x1a\n")],
  jpeg: ["image/jpeg", (s: string) => s.startsWith("\xff\xd8\xff")],
  gif: ["image/gif", (s: string) => /^GIF8[79]a/.test(s)],
  webp: ["image/webp", (s: string) => /^RIFF.{4}WEBP/s.test(s)],
  pdf: ["application/pdf", (s: string) => s.startsWith("%PDF-")],
} as const;

/** Check size and magic bytes before accepting an upload. */
export function checkUpload(bytes: Uint8Array, opts: { maxBytes: number; allow: (keyof typeof formats)[] }) {
  if (!(bytes.length <= opts.maxBytes)) return { ok: false, reason: "too_large" } as const;
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  for (const type of opts.allow) {
    const [contentType, matches] = formats[type];
    if (matches(head)) return { ok: true, type, contentType } as const;
  }
  return { ok: false, reason: "type_not_allowed" } as const;
}
