import * as THREE from "three/webgpu";
import type { Layout } from "../layout.ts";
import type { Collider } from "./physics.ts";

/** Small helpers of the engine: easing, camera framing, the desk bounds the camera sees, the static colliders. */

export const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
export const easeOut = (t: number) => 1 - (1 - t) ** 3;
export const clamp01 = (t: number) => Math.min(1, Math.max(0, t));

export const MINI_TOP = 0.05;
export const LIFT = 0.092;
const FAR_Z = -0.47;

/** Ground point seen at NDC (x, y): where the ray meets y = h, kept in front of the back of the desk. */
export function groundAt(camera: THREE.Camera, x: number, y: number, h = 0.01): THREE.Vector3 {
  const ray = new THREE.Raycaster();
  ray.setFromCamera(new THREE.Vector2(x, y), camera);
  const o = ray.ray.origin;
  const d = ray.ray.direction;
  let t = d.y < -1e-4 ? (h - o.y) / d.y : Number.POSITIVE_INFINITY;
  let p = o.clone().addScaledVector(d, Number.isFinite(t) ? t : 0);
  if (!Number.isFinite(t) || p.z < FAR_Z) {
    t = (FAR_Z - o.z) / d.z;
    p = o.clone().addScaledVector(d, t);
    p.y = h;
  }
  return p;
}

/** The four corners of the visible, tile-safe desk area: near-left, near-right, far-right, far-left. */
export function visibleDesk(camera: THREE.Camera, safe: Layout["safe"]): THREE.Vector3[] {
  return [
    groundAt(camera, safe.left, safe.bottom),
    groundAt(camera, safe.right, safe.bottom),
    groundAt(camera, safe.right, safe.top),
    groundAt(camera, safe.left, safe.top),
  ];
}

/** Mac mini footprint half size (m) and the room a tile needs in front of it to pop off. */
const MINI_HALF = 0.0635;
const POP_ROOM = 0.03;

/**
 * The box the invisible walls follow: the tile-safe area, pulled down where needed so the Mac mini and a tile popping
 * off it stand inside. On portrait phones the mini sits in front of the safe area (just above the card); walls along
 * the safe line alone stopped every drag short of the mini and kept popped tiles trapped in front of it, under the card.
 */
export function fenceSafe(camera: THREE.Camera, l: Layout): Layout["safe"] {
  const front = new THREE.Vector3(l.mini.x, 0, l.mini.z + MINI_HALF + POP_ROOM).project(camera);
  return { ...l.safe, bottom: Math.max(-0.98, Math.min(l.safe.bottom, front.y)) };
}

/** Places on the visible desk that are clear of the devices (where tiles land and pop off to). */
export function freeSpot(corners: THREE.Vector3[], l: Layout, rand: () => number, margin = 0.07): THREE.Vector3 {
  const [nl, nr, fr, fl] = corners as [THREE.Vector3, THREE.Vector3, THREE.Vector3, THREE.Vector3];
  const keep: [number, number, number][] = [
    [l.mini.x, l.mini.z, 0.13],
    [l.display.x, l.display.z - 0.04, 0.16],
    [l.iphone.x, l.iphone.z - 0.02, 0.1],
    [l.watch.x, l.watch.z, 0.11],
  ];
  let best = nl.clone().lerp(nr, 0.5);
  for (let k = 0; k < 40; k++) {
    const u = 0.08 + rand() * 0.84;
    const v = 0.06 + rand() * 0.6;
    const p = nl.clone().lerp(nr, u).lerp(fl.clone().lerp(fr, u), v);
    best = p;
    if (keep.every(([x, z, r]) => Math.hypot(p.x - x, p.z - z) > r + margin * 0)) return p;
  }
  return best;
}

/** Invisible walls along the edges of the visible desk and a ceiling, so a throw never loses a tile off screen. */
export function wallsFor(corners: THREE.Vector3[]): Collider[] {
  const out: Collider[] = [];
  const cx = corners.reduce((s, c) => s + c.x, 0) / 4;
  const cz = corners.reduce((s, c) => s + c.z, 0) / 4;
  for (let i = 0; i < 4; i++) {
    const a = corners[i] as THREE.Vector3;
    const b = corners[(i + 1) % 4] as THREE.Vector3;
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    let mx = (a.x + b.x) / 2;
    let mz = (a.z + b.z) / 2;
    // Push the wall out by its half thickness, away from the centre.
    const nx = mx - cx;
    const nz = mz - cz;
    const nl = Math.hypot(nx, nz) || 1;
    mx += (nx / nl) * 0.03;
    mz += (nz / nl) * 0.03;
    out.push({ half: [len / 2 + 0.1, 0.4, 0.03], at: [mx, 0.4, mz], yaw: -Math.atan2(b.z - a.z, b.x - a.x) });
  }
  out.push({ half: [2, 0.02, 2], at: [cx, 0.42, cz] });
  return out;
}

/** The static colliders of the devices at their layout positions. */
export function deviceColliders(l: Layout): Collider[] {
  const off = (p: { x: number; z: number; yaw: number }, lx: number, lz: number): [number, number] => {
    const c = Math.cos(p.yaw);
    const s = Math.sin(p.yaw);
    return [p.x + lx * c + lz * s, p.z - lx * s + lz * c];
  };
  const [fx, fz] = off(l.display, 0, -0.04);
  const [px, pz] = off(l.display, 0, 0.026);
  const [ix, iz] = off(l.iphone, 0, -0.02);
  return [
    { half: [0.0635, 0.025, 0.0635], at: [l.mini.x, 0.025, l.mini.z], yaw: l.mini.yaw, round: 0.008 },
    { half: [0.065, 0.004, 0.085], at: [fx, 0.004, fz], yaw: l.display.yaw },
    { half: [0.315, 0.185, 0.012], at: [px, 0.1 + 0.18, pz], yaw: l.display.yaw },
    { half: [0.042, 0.075, 0.042], at: [ix, 0.075, iz], yaw: l.iphone.yaw },
    { half: [0.022, 0.008, 0.095], at: [l.watch.x, 0.008, l.watch.z], yaw: l.watch.yaw },
  ];
}

/** A radial glow texture (white centre to transparent) for the halo under the Mac mini. */
export function glowTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const ctx = c.getContext("2d") as CanvasRenderingContext2D;
  const g = ctx.createRadialGradient(128, 128, 20, 128, 128, 128);
  g.addColorStop(0, "rgba(255,255,255,1)");
  g.addColorStop(0.45, "rgba(255,255,255,0.35)");
  g.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, 256, 256);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 256);
  return new THREE.CanvasTexture(c);
}

/** A cable from the back of the Mac mini to the display foot, lying on the desk. */
export function cableGeometry(l: Layout): THREE.TubeGeometry {
  const r = 0.0026;
  const a = new THREE.Vector3(l.mini.x - 0.03, r, l.mini.z - 0.064);
  const d = new THREE.Vector3(l.display.x + 0.03, r, l.display.z - 0.12);
  const mid = a.clone().lerp(d, 0.5);
  mid.x -= 0.08;
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(a.x, 0.02, a.z + 0.002),
    new THREE.Vector3(a.x, r, a.z - 0.03),
    mid,
    d,
    new THREE.Vector3(d.x, 0.012, d.z + 0.03),
  ]);
  return new THREE.TubeGeometry(curve, 64, r, 10, false);
}

/** The shared picture: the frame on `src` with a caption strip below it. */
export function captioned(src: HTMLCanvasElement, caption: string): Promise<Blob | null> {
  const w = 1600;
  const h = Math.round((w * src.height) / src.width);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h + 120;
  const ctx = c.getContext("2d") as CanvasRenderingContext2D;
  ctx.drawImage(src, 0, 0, w, h);
  ctx.fillStyle = "#0b0c0e";
  ctx.fillRect(0, h, w, 120);
  ctx.fillStyle = "#f4f7ff";
  ctx.font = `500 34px -apple-system, "SF Pro Display", "Helvetica Neue", Arial, sans-serif`;
  ctx.textBaseline = "middle";
  ctx.fillText(caption, 48, h + 50);
  ctx.fillStyle = "rgba(244,247,255,0.55)";
  ctx.font = `400 24px -apple-system, "SF Pro Text", "Helvetica Neue", Arial, sans-serif`;
  ctx.fillText("www.khanhduy.com", 48, h + 90);
  return new Promise((r) => c.toBlob(r, "image/jpeg", 0.9));
}
