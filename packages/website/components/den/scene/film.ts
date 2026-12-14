import type { LedState } from "./corridor.ts";
import { createStage, type Stage } from "./stage.ts";
import { FILM_FPS, filmProgress, filmTime } from "./timeline.ts";

/**
 * Film entry: `/?render&frame=n&frames=240&w=1920&h=1080&portrait=0&spp=16` (or `&p=0.2` for a still at a page
 * progress). Renders on a fixed-size canvas at DPR 1 and exposes `window.__den` so `scripts/render-film.ts` can step
 * frames without reloading: `await __den.frame(n)` renders one frame; the canvas then holds it.
 */

export interface RenderParams {
  frame: number | null;
  frames: number;
  p: number | null;
  w: number;
  h: number;
  portrait: boolean;
  spp: number;
}

const num = (v: string | null, d: number) => (v !== null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);

export function readRenderParams(search: string): RenderParams | null {
  const q = new URLSearchParams(search);
  if (!q.has("render")) return null;
  const portrait = q.get("portrait") === "1" || q.get("portrait") === "";
  return {
    frame: q.has("frame") ? Math.max(0, Math.floor(num(q.get("frame"), 0))) : null,
    frames: Math.max(2, Math.floor(num(q.get("frames"), 240))),
    p: q.has("p") ? num(q.get("p"), 0) : null,
    w: Math.min(3840, Math.max(64, Math.floor(num(q.get("w"), portrait ? 720 : 1920)))),
    h: Math.min(3840, Math.max(64, Math.floor(num(q.get("h"), portrait ? 1280 : 1080)))),
    portrait,
    spp: Math.min(256, Math.max(1, Math.floor(num(q.get("spp"), 16)))),
  };
}

declare global {
  interface Window {
    __den?: {
      params: RenderParams;
      gpu: string;
      frame(n: number, spp?: number): Promise<number>;
      at(p: number, time: number, spp?: number): Promise<number>;
      png(): string;
    };
    __denFrame?: number;
  }
}

export async function startFilm(canvas: HTMLCanvasElement, params: RenderParams, leds: LedState[]): Promise<Stage> {
  canvas.width = params.w;
  canvas.height = params.h;
  canvas.style.width = `${params.w}px`;
  canvas.style.height = `${params.h}px`;
  const stage = await createStage({
    canvas,
    width: params.w,
    height: params.h,
    dpr: 1,
    mode: "render",
    portrait: params.portrait,
    leds,
  });
  const gl = stage.renderer.getContext();
  const dbg = gl.getExtension("WEBGL_debug_renderer_info");
  const gpu = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  const finish = () => {
    // Wait for the GPU so timings and the read-back are honest.
    gl.finish();
    return performance.now();
  };
  window.__den = {
    params,
    gpu,
    async frame(n, spp = params.spp) {
      const t0 = performance.now();
      stage.frame({ p: filmProgress(n, params.frames), time: filmTime(n), spp });
      window.__denFrame = n;
      return finish() - t0;
    },
    async at(p, time, spp = params.spp) {
      const t0 = performance.now();
      stage.frame({ p, time, spp });
      return finish() - t0;
    },
    png: () => canvas.toDataURL("image/png"),
  };
  if (params.p !== null) await window.__den.at(params.p, params.p * 10, params.spp);
  else if (params.frame !== null) await window.__den.frame(params.frame);
  document.documentElement.dataset.denReady = "1";
  return stage;
}

export { FILM_FPS };
