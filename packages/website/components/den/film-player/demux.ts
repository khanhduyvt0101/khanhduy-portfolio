import { createFile, DataStream, Endianness, MP4BoxBuffer, type Sample, type VisualSampleEntry } from "mp4box";

/**
 * mp4box demux of a whole (short, faststart) film file: the decoder config and every sample in decode order, plus
 * the presentation order (frame index = position by composition time). The film files are a few MB, so they are
 * fetched once and kept as encoded chunks; only decoded frames are bounded (see `webcodecs.ts`).
 */
export interface FilmSample {
  data: Uint8Array<ArrayBuffer>;
  key: boolean;
  /** Composition time, microseconds (the VideoFrame timestamp). */
  timestamp: number;
  duration: number;
}

export interface DemuxedFilm {
  codec: string;
  description?: Uint8Array;
  width: number;
  height: number;
  /** Samples in decode order. */
  samples: FilmSample[];
  /** Frame index (presentation order) -> composition time in microseconds. */
  frameTimes: number[];
  /** Frame index -> mid-frame time in seconds (for `<video>.currentTime` seeks). */
  seekTimes: number[];
}

/** The codec box (avcC / av1C) without its 8-byte header: the WebCodecs `description`. */
function descriptionOf(entry: VisualSampleEntry): Uint8Array | undefined {
  const box = entry.avcC ?? entry.hvcC ?? entry.vpcC ?? entry.av1C;
  if (!box) return undefined;
  const stream = new DataStream(undefined, 0, Endianness.BIG_ENDIAN);
  box.write(stream as never);
  return new Uint8Array((stream.buffer as ArrayBuffer).slice(8));
}

export function demux(buffer: ArrayBuffer): Promise<DemuxedFilm> {
  return new Promise((resolve, reject) => {
    const file = createFile();
    const samples: Sample[] = [];
    let trackId = -1;
    let total = 0;
    let meta: Omit<DemuxedFilm, "samples" | "frameTimes" | "seekTimes"> | null = null;
    file.onError = (_module: string, message: string) => reject(new Error(message));
    file.onReady = (info) => {
      const track = info.videoTracks[0];
      if (!track) {
        reject(new Error("no video track"));
        return;
      }
      trackId = track.id;
      total = track.nb_samples;
      const entry = file.getTrackById(track.id).mdia.minf.stbl.stsd.entries[0] as VisualSampleEntry;
      meta = {
        codec: track.codec,
        description: descriptionOf(entry),
        width: track.video?.width ?? track.track_width,
        height: track.video?.height ?? track.track_height,
      };
      file.setExtractionOptions(track.id, undefined, { nbSamples: total });
      file.start();
    };
    file.onSamples = (id, _user, batch) => {
      if (id !== trackId) return;
      samples.push(...batch);
      if (samples.length < total || !meta) return;
      const us = (s: Sample, t: number) => Math.round((t * 1e6) / s.timescale);
      const film: FilmSample[] = samples.map((s) => ({
        data: s.data as Uint8Array<ArrayBuffer>,
        key: s.is_sync,
        timestamp: us(s, s.cts),
        duration: us(s, s.duration),
      }));
      const byTime = [...samples].sort((a, b) => a.cts - b.cts);
      resolve({
        ...meta,
        samples: film,
        frameTimes: byTime.map((s) => us(s, s.cts)),
        seekTimes: byTime.map((s) => (s.cts + s.duration / 2) / s.timescale),
      });
    };
    file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(buffer, 0), true);
    file.flush();
  });
}
