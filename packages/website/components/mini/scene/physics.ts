import type RAPIER_NS from "@dimforge/rapier3d-compat";
import * as THREE from "three/webgpu";
import { TILE, TILE_H } from "./tiles.ts";

/**
 * Rapier world of the desk (lazy-loaded WebAssembly). Fixed 120 Hz steps with render interpolation, so tiles never
 * jitter on 60, 90 or 120 Hz screens. A held tile follows the pointer through a critically damped spring (it lags
 * a hair, which reads as weight), leans into its motion and keeps its velocity when let go (a throw). Scripted moves
 * (the hop onto the Mac mini, the press, the pop-off) drive the body kinematically.
 */

type Rapier = typeof RAPIER_NS;
export type Mode = "free" | "held" | "auto";

export interface Pose {
  p: THREE.Vector3;
  q: THREE.Quaternion;
}

export interface Body {
  rb: RAPIER_NS.RigidBody;
  mode: Mode;
  prev: Pose;
  curr: Pose;
  target: THREE.Vector3;
  /** Pose the scripted move wants this step. */
  auto: Pose;
  lastClack: number;
  /** Fixed steps this free body has been nearly still. */
  still: number;
}

export interface Collider {
  /** Half extents (x, y, z) and centre; yaw about y. */
  half: [number, number, number];
  at: [number, number, number];
  yaw?: number;
  round?: number;
}

const STEP = 1 / 120;
const K = 820;
const C = 2 * 0.9 * Math.sqrt(K);
const MAX_V = 3.4;

export interface Physics {
  bodies: Body[];
  addTile(p: THREE.Vector3, q: THREE.Quaternion): Body;
  setStatics(list: Collider[]): void;
  /** Advance by `dt` seconds of wall time; returns the interpolation factor for `pose`. */
  advance(dt: number, now: number, onImpact: (body: Body, force: number) => void): number;
  pose(b: Body, alpha: number, outP: THREE.Vector3, outQ: THREE.Quaternion): void;
  setMode(b: Body, mode: Mode): void;
  teleport(b: Body, p: THREE.Vector3, q: THREE.Quaternion, v?: THREE.Vector3): void;
  kick(b: Body, v: THREE.Vector3, spin: THREE.Vector3): void;
  speed(b: Body): number;
  awake(): boolean;
}

export async function createPhysics(): Promise<Physics> {
  const R: Rapier = (await import("@dimforge/rapier3d-compat")).default;
  await R.init();
  const world = new R.World({ x: 0, y: -9.81 * 1.25, z: 0 });
  world.timestep = STEP;
  const queue = new R.EventQueue(true);
  const bodies: Body[] = [];
  const byHandle = new Map<number, Body>();
  let statics: RAPIER_NS.Collider[] = [];
  let acc = 0;

  // The desk top: a thick slab under y = 0.
  world.createCollider(R.ColliderDesc.cuboid(3, 0.05, 3).setTranslation(0, -0.05, 0).setFriction(0.7));

  const tmpQ = new THREE.Quaternion();
  const tmpE = new THREE.Euler();
  const lean = new THREE.Vector3();
  const v3 = new THREE.Vector3();

  const read = (b: Body, into: Pose) => {
    const t = b.rb.translation();
    const r = b.rb.rotation();
    into.p.set(t.x, t.y, t.z);
    into.q.set(r.x, r.y, r.z, r.w);
  };

  function control(b: Body) {
    if (b.mode === "auto") {
      b.rb.setNextKinematicTranslation(b.auto.p);
      b.rb.setNextKinematicRotation(b.auto.q);
      return;
    }
    if (b.mode !== "held") return;
    const p = b.rb.translation();
    const v = b.rb.linvel();
    // Spring towards the pointer target, critically damped (no overshoot, no buzz).
    const ax = (b.target.x - p.x) * K - v.x * C;
    const ay = (b.target.y - p.y) * K - v.y * C;
    const az = (b.target.z - p.z) * K - v.z * C;
    v3.set(v.x + ax * STEP, v.y + ay * STEP, v.z + az * STEP);
    if (v3.length() > MAX_V) v3.setLength(MAX_V);
    b.rb.setLinvel(v3, true);
    // Level, keep the yaw, lean into the motion as if pinched at the top.
    const r = b.rb.rotation();
    tmpQ.set(r.x, r.y, r.z, r.w);
    tmpE.setFromQuaternion(tmpQ, "YXZ");
    const yaw = tmpE.y;
    const horiz = Math.hypot(v3.x, v3.z);
    const tilt = Math.min(0.38, horiz * 0.16);
    lean.set(v3.z, 0, -v3.x);
    if (horiz > 1e-4) lean.divideScalar(horiz);
    const want = new THREE.Quaternion().setFromAxisAngle(lean, tilt);
    want.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw));
    const err = want.multiply(tmpQ.invert());
    if (err.w < 0) err.set(-err.x, -err.y, -err.z, -err.w);
    const angle = 2 * Math.acos(Math.min(1, err.w));
    const s = Math.sqrt(Math.max(1e-9, 1 - err.w * err.w));
    const gain = Math.min(22, angle * 22) / Math.max(angle, 1e-6);
    b.rb.setAngvel(
      { x: (err.x / s) * angle * gain, y: (err.y / s) * angle * gain, z: (err.z / s) * angle * gain },
      true,
    );
  }

  // Rapier's own sleep thresholds are generous for 7 cm bodies: a resting tile can creep for a second. A free tile
  // that has been nearly still for 0.2 s is damped hard and then put to sleep, so it rests dead still.
  function settle(b: Body) {
    if (b.mode !== "free" || b.rb.isSleeping()) {
      b.still = 0;
      return;
    }
    const v = b.rb.linvel();
    const w = b.rb.angvel();
    const lin = Math.hypot(v.x, v.y, v.z);
    const ang = Math.hypot(w.x, w.y, w.z);
    const slow = lin < 0.03 && ang < 0.35;
    b.rb.setLinearDamping(slow ? 4 : 0.15);
    b.rb.setAngularDamping(slow ? 6 : 0.6);
    b.still = lin < 0.012 && ang < 0.12 ? b.still + 1 : 0;
    if (b.still > 24) {
      b.rb.setLinvel({ x: 0, y: 0, z: 0 }, false);
      b.rb.setAngvel({ x: 0, y: 0, z: 0 }, false);
      b.rb.sleep();
      b.prev.p.copy(b.curr.p);
      b.prev.q.copy(b.curr.q);
      b.still = 0;
    }
  }

  return {
    bodies,
    addTile(p, q) {
      const rb = world.createRigidBody(
        R.RigidBodyDesc.dynamic()
          .setTranslation(p.x, p.y, p.z)
          .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
          .setCcdEnabled(true)
          .setLinearDamping(0.15)
          .setAngularDamping(0.6)
          .setCanSleep(true),
      );
      const r = 0.003;
      const col = world.createCollider(
        R.ColliderDesc.roundCuboid(TILE.size / 2 - r, TILE_H / 2 - r, TILE.size / 2 - r, r)
          // Most of the mass is the aluminium base: a low centre of mass, so tiles land glass-up more often.
          .setMassProperties(
            0.1,
            { x: 0, y: -0.0035, z: 0 },
            { x: 4.8e-5, y: 9.1e-5, z: 4.8e-5 },
            { x: 0, y: 0, z: 0, w: 1 },
          )
          .setFriction(0.55)
          .setRestitution(0.22)
          .setActiveEvents(R.ActiveEvents.CONTACT_FORCE_EVENTS)
          .setContactForceEventThreshold(2.5),
        rb,
      );
      const b: Body = {
        rb,
        mode: "free",
        prev: { p: p.clone(), q: q.clone() },
        curr: { p: p.clone(), q: q.clone() },
        target: p.clone(),
        auto: { p: p.clone(), q: q.clone() },
        lastClack: 0,
        still: 0,
      };
      byHandle.set(col.handle, b);
      bodies.push(b);
      return b;
    },
    setStatics(list) {
      for (const c of statics) world.removeCollider(c, true);
      statics = list.map((c) => {
        const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), c.yaw ?? 0);
        const d = c.round
          ? R.ColliderDesc.roundCuboid(c.half[0] - c.round, c.half[1] - c.round, c.half[2] - c.round, c.round)
          : R.ColliderDesc.cuboid(...c.half);
        return world.createCollider(
          d
            .setTranslation(...c.at)
            .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
            .setFriction(0.6)
            .setRestitution(0.15),
        );
      });
      for (const b of bodies) b.rb.wakeUp();
    },
    advance(dt, now, onImpact) {
      acc += Math.min(dt, 0.1);
      let steps = 0;
      // Up to 12 steps (0.1 s) per frame: a slow frame is caught up instead of slowing the world down.
      while (acc >= STEP && steps < 12) {
        for (const b of bodies) {
          b.prev.p.copy(b.curr.p);
          b.prev.q.copy(b.curr.q);
          control(b);
        }
        world.step(queue);
        queue.drainContactForceEvents((e) => {
          const b = byHandle.get(e.collider1()) ?? byHandle.get(e.collider2());
          if (!b || now - b.lastClack < 70) return;
          b.lastClack = now;
          onImpact(b, e.maxForceMagnitude());
        });
        for (const b of bodies) {
          read(b, b.curr);
          settle(b);
        }
        acc -= STEP;
        steps++;
      }
      if (steps === 12) acc = 0;
      return acc / STEP;
    },
    pose(b, alpha, outP, outQ) {
      outP.lerpVectors(b.prev.p, b.curr.p, alpha);
      outQ.slerpQuaternions(b.prev.q, b.curr.q, alpha);
    },
    setMode(b, mode) {
      if (b.mode === mode) return;
      const kin = mode === "auto";
      b.rb.setBodyType(kin ? R.RigidBodyType.KinematicPositionBased : R.RigidBodyType.Dynamic, true);
      b.rb.setGravityScale(mode === "held" ? 0 : 1, true);
      if (mode === "auto") {
        b.auto.p.copy(b.curr.p);
        b.auto.q.copy(b.curr.q);
      }
      b.mode = mode;
      b.rb.wakeUp();
    },
    teleport(b, p, q, v) {
      b.rb.setTranslation(p, true);
      b.rb.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }, true);
      b.rb.setLinvel(v ?? { x: 0, y: 0, z: 0 }, true);
      b.rb.setAngvel({ x: 0, y: 0, z: 0 }, true);
      b.prev.p.copy(p);
      b.curr.p.copy(p);
      b.prev.q.copy(q);
      b.curr.q.copy(q);
    },
    kick(b, v, spin) {
      b.rb.setLinvel(v, true);
      b.rb.setAngvel(spin, true);
    },
    speed(b) {
      const v = b.rb.linvel();
      return Math.hypot(v.x, v.y, v.z);
    },
    awake() {
      return bodies.some((b) => b.mode !== "free" || !b.rb.isSleeping());
    },
  };
}
