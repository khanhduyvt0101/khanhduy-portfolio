# Shared security helpers

## Workers vs host

Import from `@kit/security` on Workers or Bun. Only Bun hosts can import
`publicFetch` and `isPublicAddress` from `@kit/security/public-fetch`.

## Browser and request checks

- Send JSON with restrictive defaults using `Response.json(data, { headers: API_SECURITY_HEADERS })`.
- Build a site policy with `siteCsp({ nonce, scriptSrc: STRIPE_ORIGINS, frameSrc: [TURNSTILE_ORIGIN] })`.
  Supply trusted sources and a fresh nonce per response.
- Reject cookie writes when `csrfRefused(request, ["https://example.com"])` is true.
  Authenticate bearer and service calls independently before relying on their exemption.
- Check a challenge with `await verifyTurnstile(token, { secret, hostname, action: "write" })`.
- Screen upload size and signature with `checkUpload(bytes, { maxBytes: 500000, allow: ["png"] })`.
  Validate the full file separately before processing.

## Website header policy (product-owned)

The website's CSP, framing and Permissions-Policy belong to the product: the kit sets no default for them beyond the
template's base line and adds no blanket allowance. Build them in one function of the website (add
`"@kit/security": "workspace:*"` to its package), set them on the final SSR response (`entry.server.tsx`, redirects
and error pages too) and mirror them in `public/_headers` for static assets:

```ts
import { siteCsp } from "@kit/security";
import { supportChatPermissions, withSupportChat } from "@kit/support-chat/csp";

export function siteHeaders(nonce: string, deskUrl: string): Record<string, string> {
  // connect-src 'self' covers the first-party telemetry proxy (/k); list another origin only where the page calls it
  const csp = siteCsp({ nonce, connectSrc: ["'self'"], imgSrc: ["'self'", "data:"] });
  return {
    "content-security-policy": withSupportChat(csp, deskUrl),
    "permissions-policy": supportChatPermissions(deskUrl, "geolocation=(), payment=(), usb=()"),
    "x-frame-options": "DENY",
  };
}
```

- `siteCsp` brings `default-src 'self'`, `object-src 'none'`, `base-uri 'self'`, `frame-ancestors 'none'`,
  `form-action 'self'` and a nonce `script-src`; pass the nonce to the scripts React renders. Add Turnstile, payment or
  a direct telemetry ingest origin only on the product's own decision, by exact origin (never `https:` or `*`).
- Third-party code may need more: zod 4 probes `Function("")` on its first parse (a CSP eval report) unless
  `z.config({ jitless: true })` runs first; wasm decoders need `'wasm-unsafe-eval'`. Add what the page really uses.
- Test it in the website's tests: `siteHeaders("n", "https://desk.example.com")` contains `frame-ancestors 'none'`,
  `object-src 'none'`, the nonce, and `supportChatGaps(desk, csp, permissions)` from `@kit/support-chat/csp` is empty;
  the full-gate step `support-chat:csp` passes code built with these helpers and checks `public/_headers` (it carries
  no per-response nonce: `'self'` scripts or hashes there). After the deploy, the page, a redirect and a 404 answer with
  the headers and the browser console shows no CSP report.

## Rate limits

- Read a budget with `BUCKETS.costly.limit`.
- Create one process-wide limiter with `memoryLimiter({ bucket: "write" })`.
- Create all three with `const buckets = memoryLimiters({ maxKeys: 10000 })`.
- Identify callers with `clientKey(request, "x-real-ip")`. Trust only a header the edge overwrites. IPv6 is grouped
  by /64; IPv4 and IPv4-mapped IPv6 are keyed by IPv4 address.
- Admit a request with `await limit(buckets.costly, key, { required: true })`.

Edge bindings are approximate per location. Memory counters are per process and evict old keys.
Use database counters for strict caps. Missing optional bindings allow requests. Binding errors refuse them.

## Outbound pacing

`@kit/security/pace` (no Worker or Node APIs): how fast a job calls another API, e.g. an Actor or a collector.

- Share one pace per upstream: `const bucket = new TokenBucket(2, 2)`; call `await bucket.take()` before each request.
- Honour `Retry-After` with `retryAfterMs(response.headers.get("retry-after"), Date.now())`.
- Tests pass a fake `Clock` (`{ now, sleep }`) as the third argument.

## Webhooks

Pass the original body before parsing. Check each boolean before acting.

- Verify signed interactions with `await verifyDiscord(publicKeyHex, signatureHex, timestamp, rawBody)`.
- Check a bot token with `await verifyTelegram(secret, headerValue)`.
- Authenticate a raw body with `await verifyShopify(secret, hmacHeader, rawBody)`.
- Check freshness and signatures with `await verifyStandardWebhook(secret, { id, timestamp, signature }, rawBody)`.
- Compare strings with `timingSafeEqual(expected, received)`.

## Outbound requests

- Restrict HTTPS destinations with `await guardedFetch(url, { allowOrigins: ["https://example.com"] })`.
- Classify a literal address with `isPublicAddress(ip)`.
- Pin public DNS answers and bound the decoded response with `await publicFetch(url, { maxBytes: 500000 })`.

## Credentials and auditing

- Issue a key with `const { key, lookup, hash } = await newApiKey("widget", "test")`. Show the key once.
- Find candidate records with `parseApiKey(key)?.lookup`.
- Verify the full key with `timingSafeEqual(storedHash, await hashApiKey(key))`.
- Encrypt a record with `await seal(secret, "widget", text, { binding: id, keyVersion: 2 })`.
- Read across rotation with `await open({ 1: oldSecret, 2: secret }, "widget", box, { binding: id })`.
- Record opaque IDs with `audit(track, { actor, action: "admin_read", target, outcome: "ok" })`.
