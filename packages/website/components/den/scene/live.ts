import type { LedState } from "./corridor.ts";
import { createStage, type Stage } from "./stage.ts";

/**
 * Live entry: the page's fixed canvas. Scroll progress drives the same spline as the film through a critically
 * damped follower (~0.35 s); the clock is wall time. DPR capped at 2.
 */
export async function startLive(
  canvas: HTMLCanvasElement,
  opts: { leds: LedState[]; progress: () => number; portrait: boolean },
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
  let p = opts.progress();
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
    stage.frame({ p: Math.min(1, Math.max(0, p)), time: now / 1000 });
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
    stage.dispose();
  };
}
