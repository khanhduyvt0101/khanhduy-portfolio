/**
 * Audio buffers for the desk's sound, built in small slices that yield to the main thread between them, so creating
 * them after the first gesture never makes a long task: white noise (rain, clacks, drums), vinyl crackle and a
 * generated reverb impulse. Each is built once and reused.
 */

const SLICE = 32_768;

export const yieldToMain = (): Promise<void> => {
  const s = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (s?.yield) return s.yield();
  return new Promise((done) => setTimeout(done, 0));
};

/** Fills every channel sample by sample in slices; `at(channel, i, length)` returns the value. */
async function fill(buffer: AudioBuffer, at: (channel: number, i: number, length: number) => number): Promise<void> {
  const n = buffer.length;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let start = 0; start < n; start += SLICE) {
      const end = Math.min(n, start + SLICE);
      for (let i = start; i < end; i++) data[i] = at(c, i, n);
      await yieldToMain();
    }
  }
}

/** Stereo white noise, independent per channel (a wide rain bed). */
export async function makeNoise(ctx: BaseAudioContext, seconds = 3): Promise<AudioBuffer> {
  const b = ctx.createBuffer(2, Math.round(ctx.sampleRate * seconds), ctx.sampleRate);
  await fill(b, () => Math.random() * 2 - 1);
  return b;
}

/** Vinyl surface: sparse clicks of random size, a rare pop, and a whisper of hiss. Loops seamlessly. */
export async function makeCrackle(ctx: BaseAudioContext, seconds = 5): Promise<AudioBuffer> {
  const rate = ctx.sampleRate;
  const b = ctx.createBuffer(1, Math.round(rate * seconds), rate);
  let tail = 0;
  let sign = 1;
  await fill(b, () => {
    const r = Math.random();
    if (r < 14 / rate) {
      tail = 0.08 + Math.random() * 0.25;
      sign = Math.random() < 0.5 ? -1 : 1;
    } else if (r < 14.6 / rate) {
      tail = 0.5 + Math.random() * 0.3;
      sign = Math.random() < 0.5 ? -1 : 1;
    }
    const v = tail * sign + (Math.random() * 2 - 1) * 0.004;
    tail *= 0.55;
    sign = -sign;
    return v;
  });
  return b;
}

/** A small dark room: decaying stereo noise with a short pre-delay, darker as it decays. */
export async function makeImpulse(ctx: BaseAudioContext, seconds = 2.2): Promise<AudioBuffer> {
  const rate = ctx.sampleRate;
  const b = ctx.createBuffer(2, Math.round(rate * seconds), rate);
  const pre = Math.round(rate * 0.012);
  const last = [0, 0];
  await fill(b, (c, i, n) => {
    if (i < pre) return 0;
    const x = (i - pre) / (n - pre);
    const raw = (Math.random() * 2 - 1) * (1 - x) ** 3.4;
    // One-pole low-pass whose cutoff falls with time: the tail loses its highs like a real room.
    const k = 0.55 + 0.4 * x;
    const prev = last[c] ?? 0;
    const v = prev * k + raw * (1 - k);
    last[c] = v;
    return v * 2.2;
  });
  return b;
}
