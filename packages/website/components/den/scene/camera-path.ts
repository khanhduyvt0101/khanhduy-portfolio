import * as THREE from "three";
import { BAY_COUNT, bayLocal, clamp01 } from "./timeline.ts";

/**
 * Camera paths: keyed CatmullRom splines for position and look-at target. A key has a local progress `u`; between
 * keys the camera eases (a soft dwell on each key), so the corridor settles on each bay. Pure math: the same keys
 * drive the live page and the film.
 */

export interface CameraKey {
  u: number;
  pos: [number, number, number];
  target: [number, number, number];
  /** Vertical field of view, degrees. */
  fov: number;
}

export interface CameraPose {
  pos: THREE.Vector3;
  target: THREE.Vector3;
  fov: number;
}

export class KeyedPath {
  private readonly posCurve: THREE.CatmullRomCurve3;
  private readonly targetCurve: THREE.CatmullRomCurve3;
  constructor(
    readonly keys: CameraKey[],
    private readonly dwell = 0,
  ) {
    const v = (a: [number, number, number]) => new THREE.Vector3(...a);
    this.posCurve = new THREE.CatmullRomCurve3(
      keys.map((k) => v(k.pos)),
      false,
      "centripetal",
    );
    this.targetCurve = new THREE.CatmullRomCurve3(
      keys.map((k) => v(k.target)),
      false,
      "centripetal",
    );
  }

  /** Curve parameter for local progress `u` (keys are spaced uniformly in curve parameter). */
  param(u: number): { t: number; fov: number } {
    const x = clamp01(u);
    const n = this.keys.length - 1;
    for (let i = 0; i < n; i++) {
      const a = this.keys[i] as CameraKey;
      const b = this.keys[i + 1] as CameraKey;
      if (x <= b.u || i === n - 1) {
        let f = clamp01((x - a.u) / Math.max(1e-6, b.u - a.u));
        // Dwell: ease in and out of each key.
        const s = f * f * (3 - 2 * f);
        f = f + (s - f) * this.dwell;
        return { t: (i + f) / n, fov: a.fov + (b.fov - a.fov) * f };
      }
    }
    return { t: 1, fov: (this.keys[n] as CameraKey).fov };
  }

  at(u: number, out?: CameraPose): CameraPose {
    const { t, fov } = this.param(u);
    const pose = out ?? { pos: new THREE.Vector3(), target: new THREE.Vector3(), fov };
    this.posCurve.getPoint(t, pose.pos);
    this.targetCurve.getPoint(t, pose.target);
    pose.fov = fov;
    return pose;
  }
}

type V3 = [number, number, number];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

/** Room: the hero framing, then the push-in that ends inside the LED at `led`. */
export function roomPath(led: V3, portrait: boolean): KeyedPath {
  // Three-quarter from front right and a little above: the lid, the right side and the front ports all read.
  const hero: V3 = portrait ? [0.29, 0.21, 0.56] : [0.34, 0.165, 0.35];
  // Landscape: the machine sits right of centre (about 64% of the width), clear of the headline on the left.
  const heroTarget: V3 = portrait ? [0.025, 0.085, -0.06] : [-0.1, 0.05, -0.035];
  const fov = portrait ? 44 : 27;
  return new KeyedPath([
    { u: 0, pos: add(hero, [0.012, 0.004, 0.02]), target: heroTarget, fov },
    { u: 0.4, pos: hero, target: heroTarget, fov },
    { u: 0.64, pos: portrait ? [0.15, 0.1, 0.33] : [0.14, 0.075, 0.25], target: [0.03, 0.018, 0.03], fov: fov - 2 },
    { u: 0.84, pos: add(led, [0.001, 0.0015, 0.06]), target: led, fov: fov - 4 },
    { u: 1, pos: add(led, [0, 0, 0.0012]), target: add(led, [0, 0, -0.2]), fov: fov - 6 },
  ]);
}

/** Corridor geometry shared with `corridor.ts`. */
export const CORRIDOR = { halfWidth: 1.6, height: 2.8, eye: 1.45, bayGap: 5, start: 3, exitZ: -40 } as const;
export const bayZ = (i: number) => -(i + 1) * CORRIDOR.bayGap;
/** Bays alternate: even on the left (-x), odd on the right. */
export const baySide = (i: number) => (i % 2 === 0 ? -1 : 1);

export function corridorPath(portrait: boolean): KeyedPath {
  const fov = portrait ? 62 : 42;
  const e = CORRIDOR.eye;
  const keys: CameraKey[] = [{ u: 0, pos: [0, e, CORRIDOR.start], target: [0, e, -6], fov }];
  for (let i = 0; i < BAY_COUNT; i++) {
    const s = baySide(i);
    const z = bayZ(i);
    keys.push({
      u: bayLocal(i),
      pos: [-s * (portrait ? 0.55 : 0.4), e, z + (portrait ? 2.6 : 2.1)],
      // The slab's centre (corridor.ts): it sits mid-frame, the HTML card beside it.
      target: [s * (CORRIDOR.halfWidth - 0.15), e - 0.08, z - 0.2],
      fov,
    });
  }
  keys.push({ u: 1, pos: [0, e, CORRIDOR.exitZ + 0.4], target: [0, e, CORRIDOR.exitZ - 10], fov });
  return new KeyedPath(keys, 0.55);
}

/**
 * Dawn: out through the back of the machine facing the window, then up over the lid and back, ending on the hero
 * framing at morning (the bookend of the first shot).
 */
export function dawnPath(portrait: boolean): KeyedPath {
  const fov = portrait ? 46 : 30;
  return new KeyedPath([
    { u: 0, pos: [0.0, 0.035, -0.075], target: [0.0, 0.1, -0.55], fov },
    { u: 0.45, pos: [0.03, 0.15, 0.03], target: [0.0, 0.14, -0.55], fov },
    {
      u: 1,
      pos: portrait ? [0.24, 0.22, 0.56] : [0.26, 0.2, 0.5],
      target: portrait ? [-0.02, 0.1, -0.16] : [-0.06, 0.055, -0.16],
      fov: fov - 2,
    },
  ]);
}
