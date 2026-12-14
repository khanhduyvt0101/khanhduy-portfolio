/**
 * Which version of the home page this browser gets (`components/den/den-stage.tsx`). Picked on the client after
 * hydration; the server renders the neutral page (hero over the poster, every section as HTML), so the tier never
 * changes the first paint or causes a hydration mismatch.
 *   high  = scrubbed film + the live WebGL corridor (three.js) for the bays
 *   low   = phones, coarse pointers, narrow screens, weak or integrated GPUs: the whole journey as film, HTML cards,
 *           no WebGL at all (three.js is never imported)
 *   still = prefers-reduced-motion: graded stills as a normal page, opacity crossfades only
 * `?tier=high|low|still` overrides for QA.
 */
export type Tier = "high" | "low" | "still";

const WEAK_GPU = /Intel|Mali|Adreno|PowerVR|SwiftShader|llvmpipe|Microsoft Basic/i;

const isTier = (v: string | null): v is Tier => v === "high" || v === "low" || v === "still";

/** The GPU's renderer string (unmasked when the browser allows it), or null without WebGL. */
function gpuRenderer(): string | null {
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    if (!gl) return null;
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    const name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? "");
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return name;
  } catch {
    return null;
  }
}

export function detectTier(search: string = location.search): Tier {
  const forced = new URLSearchParams(search).get("tier");
  if (isTier(forced)) return forced;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return "still";
  // Phones and tablets first: no WebGL probe at all on them.
  if (matchMedia("(pointer: coarse), (max-width: 820px)").matches) return "low";
  const nav = navigator as Navigator & { deviceMemory?: number };
  if ((nav.deviceMemory !== undefined && nav.deviceMemory < 4) || (nav.hardwareConcurrency || 8) < 4) return "low";
  const gpu = gpuRenderer();
  if (gpu === null || WEAK_GPU.test(gpu)) return "low";
  return "high";
}
