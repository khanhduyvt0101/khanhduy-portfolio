/**
 * Render tier of the desk. Pure, so it is unit-testable; the browser facts are passed in.
 *   high    clear-coat glass, bloom, soft shadow maps (redrawn only when something moves), rain, pixel ratio up to 1.5
 *   low     clear-coat glass, blob contact shadows only, no post-processing, pixel ratio 1-1.25
 *   reduced prefers-reduced-motion: no physics, the tiles sit in a row and a tap swaps the screens
 *   none    no WebGL: the poster and the HTML app list (a complete site)
 * `?tier=high|low|reduced|none` forces one (QA).
 */

export type Tier = "high" | "low" | "reduced" | "none";

export interface TierInput {
  search: string;
  reducedMotion: boolean;
  webgl2: boolean;
  webgpu: boolean;
  coarse: boolean;
  cores: number;
  memoryGb: number | undefined;
  width: number;
  height: number;
  dpr: number;
}

export function pickTier(f: TierInput): Tier {
  const forced = new URLSearchParams(f.search).get("tier");
  if (forced === "high" || forced === "low" || forced === "reduced" || forced === "none") return forced;
  if (!f.webgl2 && !f.webgpu) return "none";
  if (f.reducedMotion) return "reduced";
  const weak = f.cores <= 4 || (f.memoryGb !== undefined && f.memoryGb <= 4);
  // Phones and tablets get the low tier unless they report a strong GPU path (WebGPU) and plenty of cores.
  if (f.coarse) return f.webgpu && f.cores >= 8 && !weak ? "high" : "low";
  return weak ? "low" : "high";
}

/** Device pixel ratio the canvas renders at. */
export function pixelRatioFor(tier: Tier, dpr: number, width: number, height: number): number {
  const big = width * height > 2_600_000;
  // Fill rate is the cost that scales: 1.5x is visually indistinguishable on this dark, depth-of-field scene.
  if (tier === "high") return Math.min(dpr, big ? 1.25 : 1.5);
  return Math.min(dpr, big ? 1 : 1.25);
}
