/**
 * The journey as a pure function of scroll progress `p` (0..1), shared by the live page and the offline film so
 * both show the same frame for the same `p` (no seam at the cut). Nothing here reads a clock.
 *
 *   0.00-0.35  film: black, the LED turns on, its light reveals the Mac mini, push-in through the LED (white-out)
 *   0.35-0.90  corridor: seven bays, one app each
 *   0.90-1.00  exit at dawn: back in the room, the window has turned to morning
 */

export type Shot = "room" | "corridor" | "dawn";

export const FILM_END = 0.35;
export const EXIT_START = 0.9;
export const BAY_COUNT = 7;

export const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
/** 0 at `a`, 1 at `b`, smooth in between. */
export const smooth = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

export interface JourneyState {
  shot: Shot;
  /** Progress inside the current shot, 0..1. */
  local: number;
  /** LED power 0..1 (the first light of the film). */
  led: number;
  /** Room light (window, neon) 0..1: the LED reveals the machine first, the city follows. */
  ambient: number;
  /** White-out over the frame at the two cuts, 0..1. */
  white: number;
  /** Fade from black at the very start, 0..1 (1 = black). */
  black: number;
}

export function journey(p: number): JourneyState {
  const x = clamp01(p);
  const white = Math.max(
    smooth(0.3, FILM_END, x) * (1 - smooth(FILM_END, 0.385, x)),
    smooth(0.875, EXIT_START, x) * (1 - smooth(EXIT_START, 0.935, x)),
  );
  // The step at the cut is hidden by the white peak: white is 1 exactly at FILM_END and EXIT_START.
  const shot: Shot = x < FILM_END ? "room" : x < EXIT_START ? "corridor" : "dawn";
  const local =
    shot === "room"
      ? x / FILM_END
      : shot === "corridor"
        ? (x - FILM_END) / (EXIT_START - FILM_END)
        : (x - EXIT_START) / (1 - EXIT_START);
  return {
    shot,
    local,
    // Frame 0 is the lit hero (it is the poster, the LCP image). The LED's first light is a CSS intro over it.
    led: 1,
    ambient: 1,
    white,
    black: 0,
  };
}

/** Where bay `i` (0-based) is centred, in corridor-local progress and in page progress. */
export const bayLocal = (i: number) => (i + 0.5) / BAY_COUNT;
export const bayProgress = (i: number) => FILM_END + bayLocal(i) * (EXIT_START - FILM_END);

/**
 * (film fraction, page progress) knots. The low tier plays the whole journey from the film, so the corridor gets
 * enough frames to hold on every bay; the high tier cuts to the live corridor inside the white-out.
 */
export const FILM_KNOTS: readonly (readonly [number, number])[] = [
  [0, 0],
  [0.4, FILM_END],
  [0.86, EXIT_START],
  [1, 1],
];
/** Frames in the final film (both cuts). */
export const FILM_FRAMES = 300;

function piecewise(x: number, from: 0 | 1): number {
  const to = from === 0 ? 1 : 0;
  for (let k = 1; k < FILM_KNOTS.length; k++) {
    const a = FILM_KNOTS[k - 1] as readonly [number, number];
    const b = FILM_KNOTS[k] as readonly [number, number];
    if (x <= b[from]) return a[to] + ((x - a[from]) / (b[from] - a[from])) * (b[to] - a[to]);
  }
  return 1;
}

export function filmProgress(frame: number, frames: number): number {
  return piecewise(clamp01(frame / Math.max(1, frames - 1)), 0);
}

/** Page progress -> film frame (float; the scrubber rounds). Inverse of `filmProgress`. */
export function filmFrame(p: number, frames: number): number {
  return piecewise(clamp01(p), 1) * (frames - 1);
}

/** Seconds on the deterministic film clock (rain, flicker) for a frame. */
export const FILM_FPS = 30;
export const filmTime = (frame: number) => frame / FILM_FPS;

/** Half-width of the film <-> live crossfade around each cut (inside the white-out, which peaks at the cut). */
export const CUT_FADE = 0.01;

/** Opacity of the live corridor canvas over the film on the high tier: 1 between the cuts, 0 outside. */
export const liveOpacity = (p: number) =>
  smooth(FILM_END - CUT_FADE, FILM_END + CUT_FADE, p) * (1 - smooth(EXIT_START - CUT_FADE, EXIT_START + CUT_FADE, p));
