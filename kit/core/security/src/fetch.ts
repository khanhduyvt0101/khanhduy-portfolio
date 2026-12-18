// Restrict outbound requests to configured HTTPS origins.
/** Check the destination before each manual redirect. */
export async function guardedFetch(
  url: string | URL,
  { allowOrigins, maxRedirects = 3, ...init }: RequestInit & { allowOrigins: readonly string[]; maxRedirects?: number },
  f = fetch,
): Promise<Response> {
  let target = URL.parse(url);
  for (let hop = 0; ; hop++) {
    if (!target || target.protocol !== "https:" || target.username || target.password)
      throw new Error("fetch refused: invalid HTTPS URL");
    if (/^\[|^\d+\.\d+\.\d+\.\d+$/.test(target.hostname)) throw new Error("fetch refused: IP literal");
    if (!allowOrigins.includes(target.origin)) throw new Error("fetch refused: unknown origin");
    if (!(hop <= maxRedirects)) throw new Error("fetch refused: redirect limit");
    const response = await f(target, { ...init, redirect: "manual" });
    const location = response.headers.get("location");
    if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    target = URL.parse(location, target);
  }
}
