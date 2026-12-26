import { expect, test } from "vitest";
import { type LossyDevice, settleQuestionsOnLoss } from "~/components/mini/scene/gpu-loss.ts";

/** A lost GPU made every pending three.js error scope an unhandled rejection (KHANHDUY-PORTFOLIO-1). */

const dropped = new Error("Instance dropped in popErrorScope");
const device = (lost: Promise<unknown>): LossyDevice => ({
  lost,
  popErrorScope: () => Promise.reject(dropped),
  createShaderModule: () => ({ getCompilationInfo: () => Promise.reject(dropped) }),
});

test("a question that dies with its device settles, also when the loss is told after the rejection", async () => {
  const d = device(new Promise((r) => setTimeout(r, 10)));
  settleQuestionsOnLoss(d, 100);
  await expect(d.popErrorScope()).resolves.toBeNull();
  await expect(d.createShaderModule({} as never).getCompilationInfo()).resolves.toEqual({ messages: [] });
});

test("without a loss the GPU error stays an error", async () => {
  const d = device(new Promise(() => {}));
  settleQuestionsOnLoss(d, 10);
  await expect(d.popErrorScope()).rejects.toBe(dropped);
});
