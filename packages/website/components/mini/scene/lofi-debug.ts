import { makeCrackle, makeImpulse, makeNoise } from "./audio-buffers.ts";
import { createLofi } from "./lofi.ts";

/**
 * Debug only (`?debug`, loaded on demand): renders the lofi offline with the same graph and returns a 16-bit stereo
 * WAV as base64, for level and spectrum checks without a live recording.
 */
export async function renderLofiWav(seconds: number, gain = 1): Promise<string> {
  const rate = 48_000;
  const ctx = new OfflineAudioContext(2, rate * seconds, rate);
  const [noise, crackle, impulse] = await Promise.all([makeNoise(ctx), makeCrackle(ctx), makeImpulse(ctx)]);
  const out = ctx.createGain();
  out.gain.value = gain;
  out.connect(ctx.destination);
  createLofi(ctx, out, { noise, crackle, impulse }).scheduleUntil(seconds);
  const buffer = await ctx.startRendering();
  const n = buffer.length;
  const view = new DataView(new ArrayBuffer(44 + n * 4));
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + n * 4, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, n * 4, true);
  const l = buffer.getChannelData(0);
  const r = buffer.getChannelData(1);
  for (let i = 0; i < n; i++) {
    view.setInt16(44 + i * 4, Math.max(-1, Math.min(1, l[i] ?? 0)) * 32767, true);
    view.setInt16(46 + i * 4, Math.max(-1, Math.min(1, r[i] ?? 0)) * 32767, true);
  }
  const bytes = new Uint8Array(view.buffer);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
