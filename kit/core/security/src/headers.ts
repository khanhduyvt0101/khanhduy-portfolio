// Browser policies for API responses and sites.
/** Default headers for JSON responses. */
export const API_SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
};
/** Challenge script and frame source. */
export const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";
/** Payment script sources. */
export const STRIPE_ORIGINS = ["https://js.stripe.com"];

/** Build a site policy from trusted configuration. */
export function siteCsp(
  opts: { nonce?: string; scriptSrc?: string[]; connectSrc?: string[]; frameSrc?: string[]; imgSrc?: string[] } = {},
) {
  const { nonce, scriptSrc = [], connectSrc, frameSrc, imgSrc } = opts;
  const scripts = ["'self'", ...(nonce ? [`'nonce-${nonce}'`] : []), ...scriptSrc];
  const base = "default-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";
  const rules = [base, `script-src ${scripts.join(" ")}`];
  for (const [name, sources] of Object.entries({ connect: connectSrc, frame: frameSrc, img: imgSrc })) {
    if (sources) rules.push(`${name}-src ${sources.join(" ") || "'none'"}`);
  }
  return rules.join("; ");
}

/**
 * Refuse unsafe cookie requests a browser sent from another site. Browsers send Origin (or Fetch Metadata) on every
 * cross-site write; a request with neither is not from a browser page (a native app or tool with a cookie jar) and
 * passes, so shipped clients keep working.
 */
export function csrfRefused({ method, headers }: Request, trustedOrigins: readonly string[]): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(method) || !headers.has("cookie")) return false;
  if (headers.has("authorization") || headers.has("x-service-token")) return false;
  const origin = headers.get("origin");
  const site = headers.get("sec-fetch-site");
  if (origin === null) return site !== null && site !== "same-origin";
  return !trustedOrigins.includes(origin);
}
