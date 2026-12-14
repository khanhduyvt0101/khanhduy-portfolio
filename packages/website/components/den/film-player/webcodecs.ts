import type { DemuxedFilm } from "./demux.ts";

/** Decoded frames kept around the target: ±CACHE_RADIUS (the rest are closed at once). */
export const CACHE_RADIUS = 12;

/**
 * WebCodecs scrubber: decodes whole GOPs (key frame to key frame; the films are short-GOP, g=8) around the wanted
 * frame and keeps at most ±12 decoded VideoFrames. One GOP is decoded at a time (decode + flush), nearest to the
 * target first, then ahead in the scroll direction. Every frame outside the window is closed as soon as it arrives
 * or the window moves, so GPU memory stays bounded and the main thread never holds a frame longer than needed.
 */
export interface Scrubber {
  frames: number;
  width: number;
  height: number;
  /** Sets the wanted frame; returns the best frame to show now (exact or nearest decoded), or null. */
  want(frame: number): VideoFrame | null;
  dispose(): void;
}

export function createScrubber(film: DemuxedFilm, config: VideoDecoderConfig, onFrame: () => void): Scrubber {
  const frames = film.frameTimes.length;
  const frameOf = new Map(film.frameTimes.map((t, i) => [t, i]));
  // GOPs: decode-order sample ranges, and the frame indices each one yields.
  const gops: { from: number; to: number; frames: number[] }[] = [];
  film.samples.forEach((s, i) => {
    if (s.key || gops.length === 0) gops.push({ from: i, to: i + 1, frames: [] });
    const g = gops[gops.length - 1] as (typeof gops)[number];
    g.to = i + 1;
    const f = frameOf.get(s.timestamp);
    if (f !== undefined) g.frames.push(f);
  });
  const gopOf = new Int32Array(frames);
  gops.forEach((g, gi) => {
    for (const f of g.frames) gopOf[f] = gi;
  });

  const cache = new Map<number, VideoFrame>();
  let target = 0;
  let direction = 1;
  let busy = false;
  let disposed = false;
  let failed = false;

  const inWindow = (f: number) => Math.abs(f - target) <= CACHE_RADIUS;
  const decoder = new VideoDecoder({
    output(frame) {
      const f = frameOf.get(frame.timestamp);
      if (disposed || f === undefined || !inWindow(f) || cache.has(f)) {
        frame.close();
        return;
      }
      cache.set(f, frame);
      if (f === target) onFrame();
    },
    error() {
      failed = true;
    },
  });
  decoder.configure(config);

  const evict = () => {
    for (const [f, frame] of cache)
      if (!inWindow(f)) {
        frame.close();
        cache.delete(f);
      }
  };

  /** GOPs already decoded for the current target (a guard against re-decoding a GOP that cannot fill its gap). */
  const tried = new Set<number>();

  /** The next GOP to decode: the target's, then outward (ahead in the scroll direction first). */
  const nextGop = (): number | null => {
    const tg = gopOf[target] ?? 0;
    const order = [tg];
    for (let d = 1; d <= Math.ceil(CACHE_RADIUS / 4) + 1; d++) order.push(tg + d * direction, tg - d * direction);
    for (const gi of order) {
      const g = gops[gi];
      if (!g || tried.has(gi)) continue;
      if (g.frames.some((f) => inWindow(f) && !cache.has(f))) return gi;
    }
    return null;
  };

  const pump = async () => {
    if (busy || disposed || failed) return;
    busy = true;
    try {
      for (let gi = nextGop(); gi !== null && !disposed && !failed; gi = nextGop()) {
        const g = gops[gi] as (typeof gops)[number];
        tried.add(gi);
        for (let i = g.from; i < g.to; i++) {
          const s = film.samples[i] as DemuxedFilm["samples"][number];
          decoder.decode(
            new EncodedVideoChunk({
              type: s.key ? "key" : "delta",
              timestamp: s.timestamp,
              duration: s.duration,
              data: s.data,
            }),
          );
        }
        await decoder.flush();
        evict();
      }
    } catch {
      failed = !disposed;
    } finally {
      busy = false;
    }
  };

  const nearest = (): VideoFrame | null => {
    const exact = cache.get(target);
    if (exact) return exact;
    for (let d = 1; d <= CACHE_RADIUS; d++) {
      const f = cache.get(target - d * direction) ?? cache.get(target + d * direction);
      if (f) return f;
    }
    return null;
  };

  return {
    frames,
    width: config.codedWidth ?? film.width,
    height: config.codedHeight ?? film.height,
    want(frame) {
      const f = Math.min(frames - 1, Math.max(0, Math.round(frame)));
      if (f !== target) {
        direction = f > target ? 1 : -1;
        target = f;
        tried.clear();
        evict();
      }
      void pump();
      return nearest();
    },
    dispose() {
      disposed = true;
      for (const frame of cache.values()) frame.close();
      cache.clear();
      if (decoder.state !== "closed") decoder.close();
    },
  };
}

/** True when this browser has WebCodecs video decoding at all. */
export const hasWebCodecs = () =>
  typeof window !== "undefined" && "VideoDecoder" in window && "EncodedVideoChunk" in window;

/** The decoder config of a demuxed film, or null when the browser cannot decode it. */
export async function supportedConfig(film: DemuxedFilm): Promise<VideoDecoderConfig | null> {
  const config: VideoDecoderConfig = {
    codec: film.codec,
    codedWidth: film.width,
    codedHeight: film.height,
    ...(film.description ? { description: film.description } : {}),
    optimizeForLatency: true,
  };
  try {
    return (await VideoDecoder.isConfigSupported(config)).supported ? config : null;
  } catch {
    return null;
  }
}

/** Cheap pre-check before downloading a file: can the browser decode this codec family at this size? */
export async function canDecode(codec: string, width: number, height: number): Promise<boolean> {
  try {
    return !!(await VideoDecoder.isConfigSupported({ codec, codedWidth: width, codedHeight: height })).supported;
  } catch {
    return false;
  }
}
