import { product } from "@khanhduy-portfolio/util/product";
import { env } from "cloudflare:workers";
import { type Cashbook, cashbookEnv, createCashbook } from "@kit/cashbook";
import { captureHandled } from "./telemetry.ts";

let instance: Cashbook | null = null;

/**
 * The isolate's cashbook client. Every paid call (AI, TTS, email, OCR) goes through `cashbook().guard(...)` or
 * `cashbook().guardedFetch(...)`; the billing webhook records revenue with `cashbook().recordRevenue(...)`. Entries
 * are recorded from every environment under its own tag (`APP_ENV`). In production a missing `CASHBOOK_URL` or
 * `CASHBOOK_SECRET` throws on the first request, so the deploy's health check fails instead of paid calls running
 * unguarded; elsewhere calls run unguarded with one warning. A product without a cashbook server adds
 * `missingCredential: "warn"`. `worker.ts` hands it each request's `waitUntil` so reports outlive the response.
 */
export function cashbook(): Cashbook {
  instance ??= createCashbook({
    productId: product.id,
    ...cashbookEnv(env),
    environment: env.APP_ENV,
    onError: (error) => captureHandled(error, { where: "cashbook" }),
  });
  return instance;
}

/** Tests only: forget the client so the next call reads `env` again. */
export function resetCashbook(): void {
  instance = null;
}
