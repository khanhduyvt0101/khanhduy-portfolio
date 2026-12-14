import { expect, test } from "vitest";
import {
  appleWebKit,
  nextScale,
  pickTier,
  pixelRatioFor,
  preferWebGL,
  type TierInput,
} from "~/components/mini/tier.ts";

/** Mobile smoothness: phones get the light tier and WebGL2, the canvas never renders at a phone's full 3x, and
 * dynamic resolution only ever steps down. */

const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1";
const IPHONE_CHROME =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/141.0 Mobile/15E148 Safari/604.1";
const MAC_SAFARI =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15";
const MAC_CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36";

const base: TierInput = {
  search: "",
  reducedMotion: false,
  webgl2: true,
  webgpu: true,
  coarse: false,
  cores: 8,
  memoryGb: undefined,
  width: 1440,
  height: 900,
  dpr: 2,
};

test("phones always get the low tier, even when they report a WebGPU path and 8 cores", () => {
  expect(pickTier({ ...base, coarse: true, width: 402, height: 874, dpr: 3 })).toBe("low");
  expect(pickTier({ ...base, coarse: true, width: 874, height: 402, dpr: 3 })).toBe("low");
  // A strong tablet keeps the high tier; a desktop too; `?tier=` still forces.
  expect(pickTier({ ...base, coarse: true, width: 1024, height: 1366 })).toBe("high");
  expect(pickTier(base)).toBe("high");
  expect(pickTier({ ...base, coarse: true, width: 402, height: 874, search: "?tier=high" })).toBe("high");
  expect(pickTier({ ...base, reducedMotion: true, coarse: true, width: 402, height: 874 })).toBe("reduced");
  expect(pickTier({ ...base, webgl2: false, webgpu: false })).toBe("none");
});

test("the canvas pixel ratio: phones 2x (floor 1.5x), larger screens capped 1.25 low / 1.5 high, dynamic resolution scales it down", () => {
  // Phones render sharp: 2x, never below 1.5x (or the screen's own ratio when that is lower).
  expect(pixelRatioFor("low", 3, 402, 714)).toBe(2);
  expect(pixelRatioFor("low", 3, 844, 390)).toBe(2);
  expect(pixelRatioFor("low", 3, 402, 714, 0.85)).toBe(1.7);
  expect(pixelRatioFor("low", 3, 402, 714, 0.5)).toBe(1.5);
  expect(pixelRatioFor("low", 1, 402, 714, 0.5)).toBe(1);
  expect(pixelRatioFor("high", 3, 1024, 1366)).toBe(1.5);
  expect(pixelRatioFor("high", 2, 2560, 1440)).toBe(1.25);
  expect(pixelRatioFor("low", 1, 1280, 800)).toBe(1);
  // Larger screens never below 0.75 (or the screen's own ratio when that is lower).
  expect(pixelRatioFor("low", 2, 1280, 800, 0.5)).toBe(0.75);
  expect(pixelRatioFor("low", 0.5, 1280, 800, 0.5)).toBe(0.5);
});

test("dynamic resolution steps down only when the median frame is slower than 20 ms", () => {
  expect(nextScale(1, 16.7)).toBe(1);
  expect(nextScale(1, 20)).toBe(1);
  expect(nextScale(1, 33)).toBe(0.85);
  expect(nextScale(0.85, 33)).toBe(0.72);
  let s = 1;
  for (let i = 0; i < 20; i++) s = nextScale(s, 50);
  expect(s).toBe(0.5);
});

test("WebGL2 on Safari, every iOS browser and touch devices; WebGPU stays on desktop Chromium", () => {
  const f = { search: "", maxTouchPoints: 0, coarse: false, webgpu: true };
  expect(preferWebGL({ ...f, userAgent: IPHONE_SAFARI, coarse: true, maxTouchPoints: 5 })).toBe(true);
  expect(preferWebGL({ ...f, userAgent: IPHONE_CHROME, coarse: true, maxTouchPoints: 5 })).toBe(true);
  expect(preferWebGL({ ...f, userAgent: MAC_SAFARI })).toBe(true);
  // iPadOS asks for the desktop site with a Mac user agent.
  expect(preferWebGL({ ...f, userAgent: MAC_SAFARI, maxTouchPoints: 5, coarse: true })).toBe(true);
  expect(preferWebGL({ ...f, userAgent: ANDROID_CHROME, coarse: true, maxTouchPoints: 5 })).toBe(true);
  expect(preferWebGL({ ...f, userAgent: MAC_CHROME })).toBe(false);
  expect(preferWebGL({ ...f, userAgent: MAC_CHROME, search: "?gl=webgl" })).toBe(true);
  expect(preferWebGL({ ...f, userAgent: MAC_SAFARI, search: "?gl=webgpu" })).toBe(false);
  expect(preferWebGL({ ...f, userAgent: MAC_CHROME, webgpu: false })).toBe(true);
  expect(appleWebKit(MAC_CHROME, 0)).toBe(false);
  expect(appleWebKit(IPHONE_CHROME, 5)).toBe(true);
});
