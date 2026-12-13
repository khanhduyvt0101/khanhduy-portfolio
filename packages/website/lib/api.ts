import { apiPaths, type CheckoutInput, checkoutOutputSchema, type Session, sessionSchema } from "@khanhduy-portfolio/util/api";
import { captureHandled } from "./telemetry.ts";

/** Browser calls to the API: cross-origin with the session cookie. Failures are reported and resolve to null. */
export async function fetchSession(apiUrl: string): Promise<Session | null> {
  try {
    const response = await fetch(`${apiUrl}${apiPaths.session}`, { credentials: "include" });
    const parsed = sessionSchema.safeParse(await response.json());
    return parsed.success ? parsed.data : null;
  } catch (error) {
    captureHandled(error, { where: "fetch_session" });
    return null;
  }
}

/** Opens a hosted checkout; returns its URL, or null when the user is signed out or checkout is unavailable. */
export async function startCheckout(apiUrl: string, input: CheckoutInput): Promise<string | null> {
  try {
    const response = await fetch(`${apiUrl}${apiPaths.checkout}`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    if (!response.ok) return null;
    const parsed = checkoutOutputSchema.safeParse(await response.json());
    return parsed.success ? parsed.data.url : null;
  } catch (error) {
    captureHandled(error, { where: "start_checkout" });
    return null;
  }
}

/**
 * A download or store link that keeps where the visitor came from (server `lib/attribution.ts`): asks the API for a
 * hand-off id of the visitor's touches and adds it, as `h=<id>` on a download link or inside the Play Store
 * `referrer` (`https://play.google.com/store/apps/details?id=...`). The app's first launch claims it. App Store
 * links cannot carry it: give them `ct=<channel>-<campaign>` and let the app match by Search Ads token or network.
 * No touch, tracking off or any failure: the link unchanged.
 */
export async function handoffLink(apiUrl: string, href: string): Promise<string> {
  try {
    const response = await fetch(`${apiUrl}${apiPaths.attributionHandoff}`, { method: "POST", credentials: "include" });
    const { id } = (await response.json()) as { id?: string | null };
    if (!id) return href;
    const url = new URL(href, location.href);
    if (url.hostname === "play.google.com") {
      const referrer = new URLSearchParams(url.searchParams.get("referrer") ?? "");
      referrer.set("h", id);
      url.searchParams.set("referrer", referrer.toString());
    } else url.searchParams.set("h", id);
    return url.toString();
  } catch (error) {
    captureHandled(error, { where: "handoff_link" });
    return href;
  }
}
