/**
 * The telemetry seam of the app: the only file here that imports the telemetry SDK (same exports as the website's
 * `lib/telemetry.ts`). Sends only in production with a key and host. Rules: kit/core/docs/standards/tracking.md.
 */
import type { Events } from "@khanhduy-portfolio/util/events";
import { hostsFor } from "@khanhduy-portfolio/util/hosts";
import { product } from "@khanhduy-portfolio/util/product";
import { initKit, track as kitTrack } from "@kit/watch/kit/browser";
import type { Track } from "@kit/watch/kit/events";
import type { AppConfig } from "./config.ts";

export { captureException, captureHandled, identifyUser, resetUser } from "@kit/watch/kit/browser";

export const track: Track<Events> = kitTrack;

export function initTelemetry(config: AppConfig): void {
  initKit({
    productId: product.id,
    key: import.meta.env.VITE_WATCH_KEY,
    host: import.meta.env.VITE_WATCH_HOST,
    release: config.release,
    environment: config.environment,
    service: "app",
    productionOrigins: [hostsFor({ kind: "production" }).app],
  });
}
