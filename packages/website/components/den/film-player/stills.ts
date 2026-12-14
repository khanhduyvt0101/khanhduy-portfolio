import { BAY_COUNT, bayProgress } from "../scene/timeline.ts";

/**
 * Page progress of the nine graded stills the reduced-motion tier shows (`public/den/stills/<cut>-<n>.avif`, made by
 * `scripts/encode-film.ts`): the dive, one per bay, the dawn. The hero uses the poster (frame 0).
 */
export const STILL_POINTS: readonly number[] = [
  0.22,
  ...Array.from({ length: BAY_COUNT }, (_, i) => bayProgress(i)),
  0.97,
];

export const stillUrl = (cut: "landscape" | "portrait", i: number) => `/den/stills/${cut}-${i}.avif`;
