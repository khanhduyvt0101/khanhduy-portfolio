import * as THREE from "three/webgpu";

/**
 * Loading the desk without long tasks: textures decoded off the main thread and uploaded one per task, and shader
 * warm-up that never links a pipeline synchronously.
 */

export const nextTask = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * Textures decode off the main thread: fetch, then `createImageBitmap` (an `<img>` decodes on the main thread when
 * the renderer first uploads it, which stalled the first frames). WebGPU flips while copying (`flipY` is honoured for
 * bitmaps); WebGL ignores `UNPACK_FLIP_Y` for bitmaps, so there the bitmap itself is decoded flipped.
 */
export async function loadTexture(url: string, flipInBitmap: boolean, srgb = true): Promise<THREE.Texture> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const blob = await res.blob();
  const bitmap = await createImageBitmap(blob, {
    colorSpaceConversion: "none",
    ...(flipInBitmap ? { imageOrientation: "flipY" as const } : {}),
  });
  const t = new THREE.Texture(bitmap as unknown as HTMLImageElement);
  t.flipY = !flipInBitmap;
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  t.needsUpdate = true;
  return t;
}

/** Uploads textures one per task (each upload and its mipmaps is its own GPU job), before the first draw. */
export async function uploadStaggered(renderer: THREE.WebGPURenderer, textures: (THREE.Texture | null)[]) {
  for (const t of textures) {
    if (!t) continue;
    renderer.initTexture(t);
    await nextTask();
  }
}

/** Resizes the renderer only when the size or the pixel ratio changed (each resize reallocates the canvas). */
export function rendererSizer(renderer: THREE.WebGPURenderer) {
  let applied = "";
  return (w: number, h: number, ratio: number) => {
    if (applied === `${w}x${h}@${ratio}`) return;
    applied = `${w}x${h}@${ratio}`;
    renderer.setPixelRatio(ratio);
    renderer.setSize(w, h, false);
  };
}

interface PipelineCache {
  updateForRender(renderObject: unknown): void;
  getForRender(renderObject: unknown, promises: Promise<void>[] | null): unknown;
}

/**
 * Runs `draw` (one or more renders) without linking a pipeline on the main thread. A plain first render links every
 * new pipeline synchronously: on a cold GPU shader cache (a first visit) one WebGL program held the main thread for
 * 0.4-0.6 s. Here each new render pipeline is created the way `compileAsync` creates it (KHR_parallel_shader_compile
 * on WebGL2, `createRenderPipelineAsync` on WebGPU) and the renderer skips objects whose pipeline is not ready, so the
 * draw repeats, yielding between rounds, until a round needed no new pipeline: that round drew everything.
 */
export async function drawWarm(renderer: THREE.WebGPURenderer, draw: () => void, maxRounds = 8): Promise<void> {
  const pipelines = (renderer as unknown as { _pipelines?: PipelineCache })._pipelines;
  // Renderer internals changed (a three.js upgrade): fall back to a plain draw.
  if (!pipelines || typeof pipelines.getForRender !== "function") return draw();
  for (let round = 0; round < maxRounds; round++) {
    const pending: Promise<void>[] = [];
    pipelines.updateForRender = (renderObject: unknown) => {
      pipelines.getForRender(renderObject, pending);
    };
    try {
      draw();
    } finally {
      delete (pipelines as Partial<PipelineCache>).updateForRender;
    }
    if (!pending.length) return;
    await Promise.all(pending);
    await nextTask();
  }
  draw();
}
