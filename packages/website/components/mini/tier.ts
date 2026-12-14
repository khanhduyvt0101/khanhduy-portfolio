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
  // Phones always get the low tier: a 3x screen, a phone GPU and bloom + shadow maps do not hold 60 fps. iPhones
  // also report 4 cores whatever they have, and Safari has no `deviceMemory`, so the numbers below cannot tell.
  if (f.coarse && Math.min(f.width, f.height) < 600) return "low";
  const weak = f.cores <= 4 || (f.memoryGb !== undefined && f.memoryGb <= 4);
  // Tablets get the low tier unless they report a strong GPU path (WebGPU) and plenty of cores.
  if (f.coarse) return f.webgpu && f.cores >= 8 && !weak ? "high" : "low";
  return weak ? "low" : "high";
}

/** Device pixel ratio the canvas renders at; `scale` is the dynamic resolution factor (1 = full). */
export function pixelRatioFor(tier: Tier, dpr: number, width: number, height: number, scale = 1): number {
  const big = width * height > 2_600_000;
  // Phones: a 3x screen held 30 cm from the eye shows anything under 2x as soft (owner: "blurry on the phone").
  // A phone canvas at 2x is ~1.2M pixels, about what a laptop draws at 1x, so it stays cheap; dynamic resolution
  // never takes it below 1.5x.
  if (Math.min(width, height) < 600) {
    return Math.max(Math.min(dpr, PHONE_MIN_RATIO), Math.min(dpr, PHONE_RATIO) * scale);
  }
  // Fill rate is the cost that scales: 1.5x is visually indistinguishable on this dark, depth-of-field scene.
  const cap = tier === "high" ? Math.min(dpr, big ? 1.25 : 1.5) : Math.min(dpr, big ? 1 : 1.25);
  return Math.max(Math.min(dpr, MIN_RATIO), cap * scale);
}

/** Lowest pixel ratio dynamic resolution goes down to. */
export const MIN_RATIO = 0.75;
/** Phone canvas pixel ratio, and the lowest dynamic resolution takes it to. */
export const PHONE_RATIO = 2;
export const PHONE_MIN_RATIO = 1.5;

/**
 * Dynamic resolution: given the median time between frames that were all drawn (ms), the next resolution scale.
 * Above 20 ms the scene is GPU- or fill-bound, so it renders 15% fewer pixels per step; it never scales back up in
 * the same visit (no oscillation between two sizes, each resize reallocates the canvas).
 */
export function nextScale(scale: number, medianFrameMs: number): number {
  if (medianFrameMs <= 20) return scale;
  return Math.max(0.5, Math.round(scale * 0.85 * 100) / 100);
}

export interface BackendInput {
  search: string;
  userAgent: string;
  maxTouchPoints: number;
  coarse: boolean;
  webgpu: boolean;
}

/** Any Apple WebKit browser: Safari on macOS, and every browser on iPhone and iPad (all of them are WebKit). */
export function appleWebKit(userAgent: string, maxTouchPoints: number): boolean {
  if (/iPhone|iPad|iPod/.test(userAgent)) return true;
  // iPadOS asks for the desktop site with a Mac user agent; only the touch points give it away.
  if (/Macintosh/.test(userAgent) && maxTouchPoints > 1) return true;
  return (
    /AppleWebKit/.test(userAgent) && /Version\/\d/.test(userAgent) && !/Chrome|Chromium|Edg|OPR|Firefox/.test(userAgent)
  );
}

/**
 * Whether the renderer runs on WebGL2 instead of WebGPU. WebGL2 everywhere except desktop Chromium/Firefox: WebKit's
 * WebGPU (Safari 26 on iPhone, iPad and Mac) and mobile GPU drivers stall on pipeline compiles and canvas resizes
 * with three's WebGPU backend, while the WebGL2 backend draws the same frame. `?gl=webgl|webgpu` forces one (QA).
 */
export function preferWebGL(f: BackendInput): boolean {
  const forced = new URLSearchParams(f.search).get("gl");
  if (!f.webgpu || forced === "webgl") return true;
  if (forced === "webgpu") return false;
  return f.coarse || appleWebKit(f.userAgent, f.maxTouchPoints);
}
