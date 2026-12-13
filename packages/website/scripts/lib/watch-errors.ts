/** Watch error check of the rollout for this product (`@kit/rollout`; WATCH_URL + WATCH_READ_TOKEN on the deploy machine). */
import { product } from "@khanhduy-portfolio/util/product";
import { errorsSince as count, type ErrorCheck, type ErrorScope } from "@kit/rollout";

export type ErrorCount = ErrorCheck;

/** `scope.service`: the watch services of the Worker being rolled out; only issues new in this release count. */
export const errorsSince = (
  release: string,
  sinceMs: number,
  scope: ErrorScope = {},
  fetcher: typeof fetch = fetch,
): Promise<ErrorCheck> => count(product.id, release, sinceMs, fetcher, scope);
