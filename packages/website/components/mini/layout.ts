/**
 * Where everything stands on the desk and where the camera looks, per viewport shape. Pure (no three.js), so it is
 * unit-testable. Units: metres; the desk top is y = 0, +z points at the viewer, +x to the right.
 *
 * Landscape: a three-quarter view across the desk, the display behind, the Mac mini centre stage, the iPhone and the
 * Watch on the right, the tiles on the mat in front. Portrait: the camera rises and the desk is re-dressed vertically,
 * the display at the top, the iPhone and Watch in the middle, and the Mac mini in the lower third.
 */

export type Vec3 = [number, number, number];

export interface Placement {
  x: number;
  z: number;
  /** Rotation about y, radians. */
  yaw: number;
}

export interface Layout {
  portrait: boolean;
  camera: { position: Vec3; target: Vec3; fov: number };
  mini: Placement;
  display: Placement;
  iphone: Placement;
  watch: Placement;
  /** The display is scaled down on narrow screens so the skyline stays visible above it. */
  displayScale: number;
  lamp: Vec3;
  /** Screen-space box (NDC, -1..1) the tiles stay in: clear of the header above and of the app card (bottom-left
   * on landscape screens, a bottom sheet on portrait ones). */
  safe: { top: number; bottom: number; left: number; right: number };
}

export function layoutFor(width: number, height: number): Layout {
  const aspect = width / Math.max(1, height);
  if (aspect < 0.82) return portrait(aspect, height);
  return landscape(aspect, width);
}

/** The card's column on landscape screens (CSS: min(420px, 34vw) plus the page padding), in NDC. */
export function cardEdge(width: number): number {
  const pad = Math.min(44, Math.max(16, width * 0.032));
  return -1 + (2 * (Math.min(420, width * 0.34) + pad + 16)) / Math.max(1, width);
}

function landscape(aspect: number, width: number): Layout {
  // Wider screens see more desk; keep the content box (about 0.95 m) filling the width.
  const fov = aspect > 1.9 ? 25 : aspect > 1.45 ? 28 : 32;
  const dist = aspect > 1.9 ? 1.42 : aspect > 1.45 ? 1.38 : 1.44 + (1.45 - aspect) * 0.6;
  // Aim left of the machine so the desk sits right of the HUD column (headline above, card below), and high
  // enough that the rain-streaked skyline fills the top of the frame above the display.
  const target: Vec3 = [-0.05, 0.2, -0.16];
  const el = 0.27;
  const az = 0.16;
  return {
    portrait: false,
    camera: {
      position: [
        target[0] + Math.sin(az) * Math.cos(el) * dist,
        target[1] + Math.sin(el) * dist,
        target[2] + Math.cos(az) * Math.cos(el) * dist,
      ],
      target,
      fov,
    },
    mini: { x: 0.05, z: -0.04, yaw: -0.05 },
    display: { x: 0.06, z: -0.42, yaw: 0 },
    iphone: { x: 0.34, z: -0.12, yaw: -0.32 },
    watch: { x: 0.3, z: 0.02, yaw: -0.5 },
    displayScale: 0.84,
    lamp: [-0.75, 0.85, 0.35],
    safe: { top: 0.5, bottom: aspect > 1.9 ? -0.78 : -0.86, left: cardEdge(width), right: 0.95 },
  };
}

function portrait(aspect: number, height: number): Layout {
  // The camera stands low enough to see the skyline through the window above the display: the headline sits on
  // the city, the display and the iPhone in the middle, the Mac mini and the tiles in the lower half.
  const fov = aspect < 0.55 ? 44 : 38;
  const dist = aspect < 0.55 ? 1.3 : 1.36;
  const target: Vec3 = [0, 0.19, -0.12];
  const el = 0.44;
  return {
    portrait: true,
    camera: {
      position: [target[0], target[1] + Math.sin(el) * dist, target[2] + Math.cos(el) * dist],
      target,
      fov,
    },
    mini: { x: 0.0, z: 0.05, yaw: 0 },
    display: { x: 0, z: -0.44, yaw: 0 },
    iphone: { x: 0.15, z: -0.16, yaw: -0.22 },
    watch: { x: -0.15, z: -0.12, yaw: 0.35 },
    displayScale: 0.66,
    lamp: [-0.6, 0.9, 0.45],
    // The card is a bottom sheet about 230 px tall.
    safe: { top: 0.1, bottom: -1 + (2 * 215) / Math.max(1, height), left: -0.9, right: 0.9 },
  };
}

/** The Ho Chi Minh City hour (0-23) at `now`. */
export function saigonHour(now: number): number {
  return Number(
    new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: "Asia/Ho_Chi_Minh" }).format(now),
  );
}

export type DayPart = "dawn" | "day" | "dusk" | "night";

/** Which skyline plate the window shows: dawn 5-7, day 7-17, dusk 17-19, night otherwise (Saigon time). */
export function dayPartAt(now: number): DayPart {
  const h = saigonHour(now);
  if (h >= 5 && h < 7) return "dawn";
  if (h >= 7 && h < 17) return "day";
  if (h >= 17 && h < 19) return "dusk";
  return "night";
}

/**
 * The window the desk shows: the concept is the desk at night, so daytime hours show the rainy night city too;
 * dawn and dusk keep their own skies (Saigon time). `?part=` previews any plate.
 */
export function windowPartAt(now: number): DayPart {
  const part = dayPartAt(now);
  return part === "day" ? "night" : part;
}

/** "02:14" in Saigon. */
export function saigonClock(now: number): string {
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "Asia/Ho_Chi_Minh",
  }).format(now);
}

/** "4:12 PM" in Saigon (stable between server and browser). */
export function saigonClock12(ms: number): string {
  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: "Asia/Ho_Chi_Minh",
  }).format(ms);
}

/** The share caption: "02:14 in Ho Chi Minh City — WakeArc on the desk." */
export function shareCaption(now: number, label: string | null): string {
  const tail = label ? `${label} on the desk.` : "a quiet night at the desk.";
  return `${saigonClock(now)} in Ho Chi Minh City — ${tail}`;
}
