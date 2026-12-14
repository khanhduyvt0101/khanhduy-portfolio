/**
 * `bun scripts/encode-film.ts <master.mp4 | frames/f%04d.png> [--portrait] [--out public/den/film]
 *   [--stills public/den/stills] [--no-stills] [--placeholder] [--fps 30] [--poster-kb 60] [--still-kb 45]
 *   [--poster-frame 0]`
 *
 * Encodes one cut of the den film (landscape 1920x1080 or, with `--portrait`, 720x1280) into what the page plays
 * (`components/den/film-player/`):
 *   <cut>-av1.mp4     AV1, libsvtav1 -g 8 -crf 32 (landscape 28) (WebCodecs, first choice)
 *   <cut>-h264.mp4    H.264, libx264 -g 8 -crf 22 (landscape 25) +faststart (WebCodecs when AV1 is not supported)
 *   <cut>-intra.mp4   H.264 all-intra, -g 1 -crf 26 (the <video> currentTime fallback without WebCodecs)
 *   poster-<cut>.avif frame 0, the LCP image, the quality is searched down until it fits `--poster-kb`
 * and nine graded stills for the reduced-motion tier (`<stills>/<cut>-<n>.avif`, see `STILL_POINTS`).
 * `--placeholder` raises every crf so draft films stay small in git. The frame count is read from the input, never
 * assumed (drafts have 240 frames, finals 300). ffmpeg: `$FFMPEG` or the Hermes tool copy (as render-film.ts).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { STILL_POINTS } from "../components/den/film-player/stills.ts";
import { filmFrame } from "../components/den/scene/timeline.ts";

const FFMPEG = process.env.FFMPEG ?? "/Users/khanhduy/.hermes/tools/ffmpeg-9.0.1-darwin-arm64/ffmpeg";

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const option = (name: string, fallback: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? (argv[i + 1] as string) : fallback;
};
const valued = new Set(["out", "stills", "fps", "poster-kb", "still-kb", "poster-frame"]);
const input = argv.find((a, i) => !a.startsWith("--") && !valued.has((argv[i - 1] ?? "").replace(/^--/, "")));
if (!input) {
  console.error("Usage: bun scripts/encode-film.ts <master.mp4 | frames/f%04d.png> [--portrait] [--placeholder]");
  process.exit(1);
}

const portrait = flag("portrait");
const cut = portrait ? "portrait" : "landscape";
const [width, height] = portrait ? [720, 1280] : [1920, 1080];
const out = option("out", "public/den/film");
const stillsDir = option("stills", "public/den/stills");
const fps = option("fps", "30");
const placeholder = flag("placeholder");
// Landscape H.264 at crf 25 keeps the high tier near its 9 MB budget on browsers without AV1 decode.
const crf = placeholder
  ? { av1: "50", h264: "34", intra: "38" }
  : { av1: flag("portrait") ? "32" : "28", h264: flag("portrait") ? "22" : "25", intra: "26" };
const isPattern = input.includes("%");

function ffmpeg(args: string[], quiet = true): string {
  const r = spawnSync(FFMPEG, ["-hide_banner", "-y", ...(quiet ? ["-loglevel", "error"] : []), ...args], {
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`ffmpeg failed (${args.join(" ")}):\n${r.stderr}`);
  return r.stderr;
}

/** Frames in the input: PNG files matching the pattern, or the decoded frame count of the master. */
function frameCount(): number {
  if (isPattern) {
    const re = new RegExp(`^${basename(input as string).replace(/%0?(\d*)d/, (_m, w) => `\\d{${w || 1},}`)}$`);
    return readdirSync(dirname(input as string)).filter((f) => re.test(f)).length;
  }
  const log = ffmpeg(["-i", input as string, "-map", "0:v:0", "-c", "copy", "-f", "null", "-"], false);
  const m = [...log.matchAll(/frame=\s*(\d+)/g)].at(-1);
  if (!m) throw new Error("could not count the frames of the input");
  return Number(m[1]);
}

const source = isPattern ? ["-framerate", fps, "-i", input] : ["-i", input];
const scale = ["-vf", `scale=${width}:${height}:flags=lanczos,setsar=1`];
const common = ["-an", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-r", fps];
const kb = (path: string) => Math.round(statSync(path).size / 1024);

function encodeVideos() {
  const av1 = join(out, `${cut}-av1.mp4`);
  ffmpeg([...source, ...scale, "-c:v", "libsvtav1", "-preset", "6", "-g", "8", "-crf", crf.av1, ...common, av1]);
  const h264 = join(out, `${cut}-h264.mp4`);
  ffmpeg([...source, ...scale, "-c:v", "libx264", "-preset", "slow", "-g", "8", "-crf", crf.h264, ...common, h264]);
  const intra = join(out, `${cut}-intra.mp4`);
  ffmpeg([...source, ...scale, "-c:v", "libx264", "-preset", "slow", "-g", "1", "-crf", crf.intra, ...common, intra]);
  for (const f of [av1, h264, intra]) console.log(`${f}  ${kb(f)} KB`);
}

/** One frame as AVIF, the quality searched down (crf up) until it fits `maxKb`. */
function avifFrame(frame: number, path: string, maxKb: number) {
  const pick = isPattern ? ["-framerate", fps, "-i", input as string] : ["-i", input as string];
  for (const q of [18, 22, 26, 30, 34, 38, 42, 46, 50]) {
    ffmpeg([
      ...pick,
      "-vf",
      `select=eq(n\\,${frame}),scale=${width}:${height}:flags=lanczos,setsar=1`,
      "-frames:v",
      "1",
      "-c:v",
      "libaom-av1",
      "-still-picture",
      "1",
      "-cpu-used",
      "4",
      "-crf",
      String(q),
      "-pix_fmt",
      "yuv420p",
      path,
    ]);
    if (kb(path) <= maxKb) break;
  }
  console.log(`${path}  ${kb(path)} KB (frame ${frame})`);
}

const frames = frameCount();
console.log(`${input}: ${frames} frames, ${cut} ${width}x${height}${placeholder ? ", placeholder quality" : ""}`);
mkdirSync(out, { recursive: true });
encodeVideos();
avifFrame(Number(option("poster-frame", "0")), join(out, `poster-${cut}.avif`), Number(option("poster-kb", "60")));
if (!flag("no-stills")) {
  mkdirSync(stillsDir, { recursive: true });
  for (const [i, p] of STILL_POINTS.entries()) {
    const path = join(stillsDir, `${cut}-${i}.avif`);
    rmSync(path, { force: true });
    avifFrame(Math.round(filmFrame(p, frames)), path, Number(option("still-kb", "45")));
  }
}
