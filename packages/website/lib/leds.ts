import type { Status } from "~/lib/status.ts";
import { isStale } from "~/lib/status.ts";

/** What a bay's LED shows: the app's live state from KV, or "unknown" when the Mac mini has not reported. */
export type BayLed = "up" | "beta" | "down" | "unknown";

/** One LED per bay, in bay order (KD-01..KD-07). A stale or missing report never shows green. */
export function bayLeds(status: Status | null, now: number, count = 7): BayLed[] {
  const stale = isStale(status, now);
  return Array.from({ length: count }, (_, i) => {
    if (stale || !status) return "unknown";
    const app = status.apps.find((a) => a.id === `kd-0${i + 1}`);
    return app ? app.status : "unknown";
  });
}

export const ledWord: Record<BayLed, string> = {
  up: "Live",
  beta: "Beta",
  down: "Down",
  unknown: "No signal",
};
