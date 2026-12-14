import { expect, test } from "vitest";
import { BPM, PHRASES, planBar, SWING, sixteenth, STEPS, stepOffset } from "~/components/mini/scene/lofi-score.ts";

/** The lofi's timing: off-beat sixteenths land late by the swing, on-beats stay on the grid, and a bar fits its length. */
test("swing pushes only the off-beat sixteenths, and every planned hit falls inside the bar", () => {
  const s = sixteenth(BPM);
  expect(stepOffset(0, s)).toBe(0);
  expect(stepOffset(2, s)).toBeCloseTo(2 * s);
  expect(stepOffset(1, s)).toBeCloseTo(SWING * 2 * s);
  expect(stepOffset(1, s, 0.5)).toBeCloseTo(s);
  expect(stepOffset(15, s)).toBeLessThan(STEPS * s);
  let seed = 7;
  const rng = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const [gm, c] = PHRASES[0] ?? [];
  if (!gm || !c) throw new Error("fixture");
  for (let i = 0; i < 50; i++) {
    const plan = planBar(gm, c, i % 4, rng);
    for (const hit of [...plan.keys, ...plan.bass, ...plan.kick, ...plan.snare, ...plan.hat, ...plan.melody])
      expect(hit.step >= 0 && hit.step < STEPS && hit.vel > 0 && hit.vel <= 1).toBe(true);
    expect(plan.kick.some((k) => k.step === 0)).toBe(true);
  }
});
