import type { LedState } from "./corridor.ts";
import { attachSlabInteraction, type SlabHost, type SlabInteraction } from "./interact.ts";
import { createStage, type Stage } from "./stage.ts";

/**
 * Live entry (high tier): the page's fixed canvas. Scroll progress drives the same spline as the film through a
 * critically damped follower (~0.35 s); the clock is wall time. DPR capped at 2. `visible()` says whether the
 * canvas is on screen (the corridor range): when it is not, nothing is rendered. The slabs tilt to the pointer and
 * open their app on click when the stage exposes `slabs` and `camera` (see `interact.ts`).
 */
export async function startLive(
  canvas: HTMLCanvasElement,
  opts: {
    leds: LedState[];
    progress: () => number;
    portrait: boolean;
    visible?: () => boolean;
    hrefs?: readonly string[];
  },
): Promise<() => void> {
  const size = () => ({ w: canvas.clientWidth || innerWidth, h: canvas.clientHeight || innerHeight });
  const dpr = () => Math.min(2, devicePixelRatio || 1);
  const { w, h } = size();
  const stage: Stage = await createStage({
    canvas,
    width: w,
    height: h,
    dpr: dpr(),
    mode: "live",
    portrait: opts.portrait,
    leds: opts.leds,
  });
  const host = stage as Stage & Partial<SlabHost>;
  const interaction: SlabInteraction | null =
    host.slabs && host.camera && opts.hrefs
      ? attachSlabInteraction({ slabs: host.slabs, camera: host.camera }, opts.hrefs, canvas)
      : null;
  let p = opts.progress();
  // Warm-up: render both sides of the first cut once while the canvas is still hidden, so its shaders compile now and not on the
  // first scroll into the corridor (a long task there would stall the scrub).
  for (const warm of [0.32, 0.6]) stage.frame({ p: warm, time: performance.now() / 1000 });
  let v = 0;
  let last = performance.now();
  let raf = 0;
  const omega = 2 / 0.35;
  const tick = (now: number) => {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    // Critically damped spring towards the scroll target.
    const x = p - opts.progress();
    const a = -omega * omega * x - 2 * omega * v;
    v += a * dt;
    p += v * dt;
    const visible = opts.visible?.() ?? true;
    interaction?.update(dt, visible);
    if (visible) stage.frame({ p: Math.min(1, Math.max(0, p)), time: now / 1000 });
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  const onResize = () => {
    const s = size();
    stage.setSize(s.w, s.h, dpr());
  };
  addEventListener("resize", onResize);
  return () => {
    cancelAnimationFrame(raf);
    removeEventListener("resize", onResize);
    interaction?.dispose();
    stage.dispose();
  };
}
