import type { WebGPURenderer } from "three/webgpu";

/**
 * Losing the GPU: its process crashed, the driver reset or the browser took the context back. The engine stops and
 * tells the page, which starts the desk once more on WebGL2 (`mini-page.tsx`).
 */

/** The browser took the GPU away; the message names the API and the reason, so equal losses group together. */
export class GpuLostError extends Error {
  readonly detail: string;
  constructor(info: { api: string; message: string; reason: string | null }) {
    super(`${info.api} device lost (${info.reason ?? "context lost"})`);
    this.name = "GpuLostError";
    this.detail = info.message;
  }
}

/** How long a GPU error waits for the news of a loss: the two arrive in either order, a few ms apart. */
const LOSS_NEWS_MS = 1000;

/** True when `lost` settles now or within `ms`. */
export function lostWithin(lost: Promise<unknown>, ms = LOSS_NEWS_MS): Promise<boolean> {
  return new Promise((done) => {
    const timer = setTimeout(() => done(false), ms);
    void lost.then(() => {
      clearTimeout(timer);
      done(true);
    });
  });
}

/** The renderer's life: `stopped` once it can draw no more, `lost` when the browser took the GPU away. */
export interface Life {
  stopped: boolean;
  lost: Promise<void>;
  /** A frame threw: stop, and tell the page (as the loss, when the throw was only its first sign). */
  threw(error: unknown): void;
}

/** Watches the renderer from before its `init()`; `onStopped` is called at most once, with the reason. */
export function watchGpu(renderer: WebGPURenderer, onStopped: (error: unknown) => void): Life {
  let markLost = () => {};
  let told = false;
  const tell = (error: unknown) => {
    if (told) return;
    told = true;
    onStopped(error);
  };
  const life: Life = {
    stopped: false,
    lost: new Promise((r) => {
      markLost = r;
    }),
    threw(error) {
      life.stopped = true;
      // After a loss `onDeviceLost` below tells the page the reason.
      void lostWithin(life.lost).then((lost) => {
        if (!lost) tell(error);
      });
    },
  };
  // three's own handler logs the loss and turns every later render into a no-op.
  const noteLoss = renderer.onDeviceLost;
  renderer.onDeviceLost = (info) => {
    noteLoss.call(renderer, info);
    life.stopped = true;
    markLost();
    tell(new GpuLostError(info));
  };
  return life;
}

interface ShaderModule {
  getCompilationInfo(): Promise<{ messages: ArrayLike<unknown> }>;
}

export interface LossyDevice {
  readonly lost: Promise<unknown>;
  popErrorScope(): Promise<unknown>;
  createShaderModule(descriptor: never): ShaderModule;
}

/**
 * three.js asks a pipeline's error scope, and the shader diagnostics of a failed one, without a rejection handler, so
 * one lost device became dozens of unhandled "Instance dropped in popErrorScope" errors. A question that dies with its
 * device has no answer to tell (no error, no messages); without a loss the rejection stays an error.
 */
export function settleQuestionsOnLoss(device: LossyDevice | null | undefined, ms = LOSS_NEWS_MS): void {
  if (!device) return; // WebGL2
  const settle = <T, E>(answer: Promise<T>, empty: E): Promise<T | E> =>
    answer.catch(async (error: unknown) => {
      if (await lostWithin(device.lost, ms)) return empty;
      throw error;
    });
  const pop = device.popErrorScope.bind(device);
  device.popErrorScope = () => settle(pop(), null);
  const create = device.createShaderModule.bind(device);
  device.createShaderModule = (descriptor) => {
    const module = create(descriptor);
    const info = module.getCompilationInfo.bind(module);
    module.getCompilationInfo = () => settle(info(), { messages: [] });
    return module;
  };
}
