/**
 * The telemetry seam of the API Worker: the only file here that imports the telemetry SDK. Product code imports
 * `track`, `identifyUser`, `captureHandled`, `withCapture` and `captureException` from this file; to use another
 * service, reimplement these exports. Rules: kit/core/docs/standards/tracking.md.
 */
import type { Events } from "@khanhduy-portfolio/util/events";
import { product } from "@khanhduy-portfolio/util/product";
import type { Track } from "@kit/watch/kit/events";
import { type KitWorkerConfig, track as kitTrack } from "@kit/watch/kit/worker";

export { captureException, captureHandled, identifyUser, withCapture } from "@kit/watch/kit/worker";

/** `track("checkout_started", { plan })`: typed from the catalogue. Sent in production only; printed in development. */
export const track: Track<Events> = kitTrack;

type TelemetryEnv = Pick<Env, "WATCH_KEY" | "WATCH_HOST" | "APP_RELEASE" | "APP_ENV"> & {
  KIT_WATCH_FORCE?: string;
  KIT_WATCH_FORCE_KEY?: string;
};

/**
 * Config of `withKitWatch` (worker.ts). `APP_ENV` decides: only `production` sends, and only production has a
 * `WATCH_KEY`. `KIT_WATCH_FORCE` + `KIT_WATCH_FORCE_KEY` (another project and its key) is the escape hatch for
 * testing the pipeline from a preview. Add `sdk: { beforeSend }` here to scrub product-specific data.
 */
export function telemetryConfig(env: TelemetryEnv): KitWorkerConfig {
  return {
    productId: product.id,
    key: env.WATCH_KEY,
    host: env.WATCH_HOST,
    release: env.APP_RELEASE,
    environment: env.APP_ENV,
    service: "worker-api",
    force: env.KIT_WATCH_FORCE,
    forceKey: env.KIT_WATCH_FORCE_KEY,
  };
}
