import { filmFrame } from "../scene/timeline.ts";
import { type DemuxedFilm, demux } from "./demux.ts";
import { type Cut, type FilmKind, filmUrl } from "./urls.ts";
import { canDecode, createScrubber, hasWebCodecs, supportedConfig } from "./webcodecs.ts";

/**
 * The scroll-scrubbed film: page progress -> film frame (`filmFrame(p, frames)`, frames counted from the file) ->
 * pixels. WebCodecs first (AV1, else H.264; short-GOP files decoded into a ±12-frame cache, drawn to a canvas); a
 * browser without WebCodecs gets the all-intra H.264 file in a `<video>` seeked with `currentTime`.
 */

export interface FilmPlayer {
  kind: "webcodecs" | "video";
  codec: string;
  frames: number;
  /** Shows page progress `p` (call every animation frame; cheap when nothing changed). True once a frame is up. */
  show(p: number): boolean;
  dispose(): void;
}

/** Codec families in order of preference, with a probe string for `isConfigSupported` before downloading. */
const CANDIDATES: readonly { kind: FilmKind; probe: string }[] = [
  { kind: "av1", probe: "av01.0.08M.08" },
  { kind: "h264", probe: "avc1.640028" },
];

const SIZE: Record<Cut, [number, number]> = { landscape: [1920, 1080], portrait: [720, 1280] };

async function load(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.arrayBuffer();
}

async function webCodecsPlayer(
  canvas: HTMLCanvasElement,
  cut: Cut,
  signal: AbortSignal,
  only?: FilmKind,
): Promise<FilmPlayer | null> {
  const [w, h] = SIZE[cut];
  for (const c of CANDIDATES) {
    if (only && c.kind !== only) continue;
    if (!(await canDecode(c.probe, w, h))) continue;
    let film: DemuxedFilm;
    try {
      film = await demux(await load(filmUrl(cut, c.kind), signal));
    } catch (error) {
      if (signal.aborted) throw error;
      continue;
    }
    const config = await supportedConfig(film);
    if (!config || signal.aborted) continue;
    const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
    if (!ctx) return null;
    canvas.width = film.width;
    canvas.height = film.height;
    let dirty = true;
    const scrubber = createScrubber(film, config, () => {
      dirty = true;
    });
    let drawnFrame = -1;
    let drawnObject: VideoFrame | null = null;
    let lastWant = -1;
    return {
      kind: "webcodecs",
      codec: film.codec,
      frames: scrubber.frames,
      show(p) {
        const want = Math.round(filmFrame(p, scrubber.frames));
        if (want === lastWant && !dirty) return drawnFrame >= 0;
        lastWant = want;
        dirty = false;
        const frame = scrubber.want(want);
        if (frame && frame !== drawnObject) {
          ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
          drawnObject = frame;
          drawnFrame = want;
        }
        return drawnFrame >= 0;
      },
      dispose: () => scrubber.dispose(),
    };
  }
  return null;
}

async function videoPlayer(video: HTMLVideoElement, cut: Cut, signal: AbortSignal): Promise<FilmPlayer | null> {
  // One download: demuxed for the exact frame times, then played from a blob URL (CSP media-src allows blob:).
  const buffer = await load(filmUrl(cut, "intra"), signal);
  const film = await demux(buffer.slice(0));
  const url = URL.createObjectURL(new Blob([buffer], { type: "video/mp4" }));
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = url;
  try {
    await new Promise<void>((resolve, reject) => {
      if (video.readyState >= 2) resolve();
      video.addEventListener("loadeddata", () => resolve(), { once: true });
      video.addEventListener("error", () => reject(new Error("video error")), { once: true });
      setTimeout(() => reject(new Error("video load timeout")), 15_000);
    });
  } catch (error) {
    URL.revokeObjectURL(url);
    video.removeAttribute("src");
    throw error;
  }
  const frames = film.seekTimes.length;
  let shown = -1;
  let ready = false;
  const onSeeked = () => {
    ready = true;
  };
  video.addEventListener("seeked", onSeeked);
  return {
    kind: "video",
    codec: film.codec,
    frames,
    show(p) {
      const want = Math.round(filmFrame(p, frames));
      if (want !== shown && !video.seeking) {
        video.currentTime = film.seekTimes[want] ?? 0;
        shown = want;
      }
      return ready;
    },
    dispose() {
      video.removeEventListener("seeked", onSeeked);
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
    },
  };
}

/** The best player this browser supports, or null (the poster stays). */
export async function createFilmPlayer(opts: {
  canvas: HTMLCanvasElement;
  video: HTMLVideoElement;
  cut: Cut;
  signal: AbortSignal;
  /** QA hook (`?film=av1|h264|video`): only this file; `intra` forces the `<video>` fallback. */
  only?: FilmKind;
}): Promise<FilmPlayer | null> {
  try {
    if (opts.only !== "intra" && hasWebCodecs()) {
      const player = await webCodecsPlayer(opts.canvas, opts.cut, opts.signal, opts.only);
      if (player) return player;
    }
    return await videoPlayer(opts.video, opts.cut, opts.signal);
  } catch {
    return null;
  }
}
