import type * as THREE from "three/webgpu";

/**
 * Shader warm-up without long tasks. A plain `render()` links every new pipeline synchronously: on a cold GPU shader
 * cache (a first visit) one WebGL program link held the main thread for 0.4-0.6 s. Here each render pipeline the draw
 * needs is created the way `compileAsync` does it (KHR_parallel_shader_compile on WebGL2, `createRenderPipelineAsync`
 * on WebGPU); objects whose pipeline is not ready yet are skipped by the renderer, so the draw is repeated, yielding
 * between rounds, until one round needed no new pipeline. That last round drew everything, so its output is complete.
 */

interface PipelineCache {
  updateForRender(renderObject: unknown): void;
  getForRender(renderObject: unknown, promises: Promise<void>[] | null): unknown;
}

export const nextTask = () => new Promise<void>((r) => setTimeout(r, 0));

export async function drawWarm(renderer: THREE.WebGPURenderer, draw: () => void, maxRounds = 8): Promise<void> {
  const pipelines = (renderer as unknown as { _pipelines?: PipelineCache })._pipelines;
  // Unknown renderer internals (a three.js upgrade): fall back to a plain draw.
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

/** Uploads textures one per task (each upload and its mipmaps is a separate GPU job), before the first draw. */
export async function uploadStaggered(
  renderer: THREE.WebGPURenderer,
  textures: (THREE.Texture | null)[],
): Promise<void> {
  for (const t of textures) {
    if (!t) continue;
    renderer.initTexture(t);
    await nextTask();
  }
}
