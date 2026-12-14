import * as THREE from "three/webgpu";
import type { MiniApp } from "../apps.ts";
import { saigonClock } from "../layout.ts";
import type { MiniOptions, Stage } from "./engine.ts";
import type { Body } from "./physics.ts";
import { displayApp, displayIdle, phoneApp, phoneIdle, watchFace } from "./screens.ts";
import { rng } from "./shapes.ts";
import { TILE, TILE_H } from "./tiles.ts";
import { clamp01, easeInOut, easeOut, freeSpot, LIFT, MINI_TOP, visibleDesk } from "./util.ts";

/**
 * Interaction and choreography: picking and dragging tiles (mouse and touch), the dock sequence (hop onto the Mac
 * mini, seat with a click, the LED flares, the app boots on its device, the tile pops back onto the mat), the
 * opening drop and auto-dock, keyboard focus, and the reduced-motion row where a tap only swaps the screens.
 */

export interface Director {
  update(dt: number, now: number): boolean;
  /** Start the opening: the tiles drop one after another (physics must be attached to `Stage` by now, if any). */
  begin(now: number): void;
  dock(slug: string): void;
  eject(): void;
  focus(index: number | null): void;
  relayout(turned: boolean): void;
  tilePosition(index: number): THREE.Vector3 | null;
  dispose(): void;
}

interface Seq {
  i: number;
  phase: "hop" | "press" | "hold";
  t: number;
  from: { p: THREE.Vector3; q: THREE.Quaternion };
  dur: number;
}

const UP = new THREE.Vector3(0, 1, 0);
/** Gap between two tiles of the opening drop, and how long a tile takes to scale in as it appears. */
const STAGGER = 0.07;
const GROW = 0.14;

export function createDirector(s: Stage, o: MiniOptions): Director {
  const { tiles, camera, canvas } = s;
  let physics: Stage["physics"] = null;
  const bodies: (Body | null)[] = tiles.map(() => null);
  const rand = rng((Date.now() / 1000) | 0);
  const shots = new Map<string, Promise<HTMLImageElement>>();
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -LIFT);
  const topPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -MINI_TOP);
  const onTop = new THREE.Vector3();
  const hit = new THREE.Vector3();
  const tmpP = new THREE.Vector3();
  const tmpQ = new THREE.Quaternion();
  const ndcY = new THREE.Vector3();
  let seq: Seq | null = null;
  let booted: string | null = null;
  let held: { i: number; id: number; t: number; x: number; y: number; moved: boolean; touch: boolean } | null = null;
  let hover = false;
  let flare = 0;
  let flareTint = "#f4f7ff";
  let focused: number | null = null;
  let begun = false;
  let autoAt = 0;
  let clock = 0;
  /** Seconds (director clock) at which each tile appears; Infinity until the opening begins. */
  const releaseAt = tiles.map(() => Number.POSITIVE_INFINITY);
  const released = tiles.map(() => false);
  /** An app asked for (key, list, hash change) before its tile landed: docked when the opening hands over. */
  let wanted: number | null = null;
  // Hidden until the opening: the first frame is the empty desk of the poster.
  for (const t of tiles) {
    t.group.visible = false;
    t.shadow.visible = false;
  }

  const miniPos = () => new THREE.Vector3(s.layout.mini.x, MINI_TOP, s.layout.mini.z);
  const shot = (app: MiniApp) => {
    let p = shots.get(app.slug);
    if (!p) {
      const img = new Image();
      img.decoding = "async";
      img.src = app.shot.src;
      p = img.decode().then(() => img);
      shots.set(app.slug, p);
    }
    return p;
  };

  // --- placement -------------------------------------------------------------------------------------------
  const desk = () => visibleDesk(camera, s.layout.safe);
  function spawn(i: number, drop: boolean) {
    const n = tiles.length;
    let p: THREE.Vector3;
    let q: THREE.Quaternion;
    if (s.reduced) {
      // A neat row along the front of the visible desk.
      const [nl, nr, fr, fl] = desk() as [THREE.Vector3, THREE.Vector3, THREE.Vector3, THREE.Vector3];
      const u = 0.1 + (0.8 * (i + 0.5)) / n;
      p = nl.clone().lerp(nr, u).lerp(fl.clone().lerp(fr, u), 0.16);
      p.y = TILE_H / 2;
      q = new THREE.Quaternion();
    } else {
      // Spread the drop: each tile lands at least 1.3 tile widths from the ones before it, so all seven icons
      // usually end face-up and readable instead of stacked.
      p = freeSpot(desk(), s.layout, rand);
      for (
        let k = 0;
        k < 30 &&
        tiles.some((t, j) => j < i && Math.hypot(t.group.position.x - p.x, t.group.position.z - p.z) < TILE.size * 1.3);
        k++
      )
        p = freeSpot(desk(), s.layout, rand);
      p.y = drop ? 0.1 + i * 0.04 + rand() * 0.02 : 0.16;
      q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rand() * 0.6 - 0.3, rand() * 6.28, rand() * 0.6 - 0.3));
    }
    const t = tiles[i];
    if (!t) return;
    if (physics) {
      const b = bodies[i] ?? physics.addTile(p, q);
      bodies[i] = b;
      physics.teleport(b, p, q, new THREE.Vector3(0, -0.4, 0));
    }
    t.group.position.copy(p);
    t.group.quaternion.copy(q);
  }

  // --- booting ---------------------------------------------------------------------------------------------
  function boot(app: MiniApp | null) {
    const now = Date.now();
    const time = saigonClock(now);
    const date = new Intl.DateTimeFormat("en-GB", {
      weekday: "long",
      day: "numeric",
      month: "long",
      timeZone: "Asia/Ho_Chi_Minh",
    }).format(now);
    booted = app?.slug ?? null;
    o.onBoot(booted);
    s.wake(2);
    if (!app) {
      s.screens.display.show(displayIdle(s.part, time));
      s.screens.iphone.show(phoneIdle(time, date));
      s.screens.watch.show(watchFace(time, null));
      return;
    }
    const onDisplay = app.boot === "mac" || app.boot === "browser";
    void shot(app).then((img) => {
      if (booted !== app.slug) return;
      s.screens.display.show(
        onDisplay ? displayApp(app, img, s.part, time) : displayIdle(s.part, time, s.apps.indexOf(app)),
      );
      s.screens.iphone.show(onDisplay ? phoneIdle(time, date) : phoneApp(img));
      s.screens.watch.show(watchFace(time, app.boot === "iphone-watch" ? app.tint : null));
      s.sound.boot();
      s.wake(2);
    });
  }

  // --- the dock sequence -----------------------------------------------------------------------------------
  function levelOn(i: number): THREE.Quaternion {
    const t = tiles[i] as (typeof tiles)[number];
    const e = new THREE.Euler().setFromQuaternion(t.group.quaternion, "YXZ");
    const yaw = s.layout.mini.yaw + Math.round((e.y - s.layout.mini.yaw) / (Math.PI / 2)) * (Math.PI / 2);
    return new THREE.Quaternion().setFromAxisAngle(UP, yaw);
  }

  function popOff(i: number) {
    const b = bodies[i];
    if (!physics || !b) return;
    physics.setMode(b, "free");
    const r = freeSpot(desk(), s.layout, rand);
    // A short hop (peak about 0.2 m): it never flies up in front of the display.
    const T = 0.38;
    const dx = r.x - b.curr.p.x;
    const dz = r.z - b.curr.p.z;
    const dy = TILE_H / 2 - b.curr.p.y;
    const g = 9.81 * 1.25;
    physics.kick(
      b,
      new THREE.Vector3(dx / T, (dy + 0.5 * g * T * T) / T, dz / T),
      new THREE.Vector3(rand() * 4 - 2, rand() * 6 - 3, rand() * 4 - 2),
    );
  }

  function dockIndex(i: number) {
    const app = s.apps[i];
    const t = tiles[i];
    if (!app || !t) return;
    if (seq && seq.i !== i) {
      const prev = seq.i;
      seq = null;
      popOff(prev);
    }
    if (s.reduced || !physics) {
      flare = 1;
      boot(app);
      return;
    }
    const b = bodies[i];
    if (!b) return;
    if (held?.i === i) held = null;
    physics.setMode(b, "auto");
    const from = { p: t.group.position.clone(), q: t.group.quaternion.clone() };
    const d = from.p.distanceTo(miniPos());
    seq = { i, phase: "hop", t: 0, from, dur: 0.3 + Math.min(0.35, d * 0.9) };
    s.wake(3);
  }

  function runSeq(dt: number) {
    if (!seq || !physics) return;
    const b = bodies[seq.i];
    if (!b) return;
    seq.t += dt;
    const m = miniPos();
    const above = new THREE.Vector3(m.x, MINI_TOP + TILE_H / 2 + 0.024, m.z);
    const seat = new THREE.Vector3(m.x, MINI_TOP + TILE_H / 2 + 0.0006, m.z);
    const level = levelOn(seq.i);
    if (seq.phase === "hop") {
      const k = clamp01(seq.t / seq.dur);
      const e = easeInOut(k);
      b.auto.p.lerpVectors(seq.from.p, above, e);
      b.auto.p.y += Math.sin(Math.PI * k) * 0.07;
      b.auto.q.slerpQuaternions(seq.from.q, level, easeOut(k));
      if (k >= 1) {
        seq.phase = "press";
        seq.t = 0;
      }
    } else if (seq.phase === "press") {
      const k = clamp01(seq.t / 0.11);
      b.auto.p.lerpVectors(above, seat, k * k);
      b.auto.q.copy(level);
      if (k >= 1) {
        seq.phase = "hold";
        seq.t = 0;
        flare = 1;
        flareTint = s.apps[seq.i]?.tint ?? "#f4f7ff";
        s.sound.seat();
        boot(s.apps[seq.i] ?? null);
      }
    } else {
      b.auto.p.copy(seat);
      b.auto.q.copy(level);
      if (seq.t > 0.85) {
        const i = seq.i;
        seq = null;
        popOff(i);
      }
    }
  }

  // --- pointer ---------------------------------------------------------------------------------------------
  function toNdc(e: { clientX: number; clientY: number }) {
    const r = canvas.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    return r;
  }

  function pick(e: { clientX: number; clientY: number }, coarse: boolean): number | null {
    const r = toNdc(e);
    const hits = ray.intersectObjects(
      tiles.filter((_, i) => released[i]).map((t) => t.group),
      true,
    );
    const name = hits[0]?.object.userData.tile as string | undefined;
    if (name) return s.apps.findIndex((a) => a.slug === name);
    if (!coarse) return null;
    // Fingers are blunt: take the nearest tile within 40 px of the touch.
    let best: number | null = null;
    let bestD = 40;
    tiles.forEach((t, i) => {
      if (!released[i]) return;
      const v = t.group.position.clone().project(camera);
      const d = Math.hypot(
        ((v.x + 1) / 2) * r.width + r.left - e.clientX,
        ((1 - v.y) / 2) * r.height + r.top - e.clientY,
      );
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  }

  function setHover(on: boolean) {
    if (on === hover) return;
    hover = on;
    o.onHover(on);
  }

  const onDown = (e: PointerEvent) => {
    if (e.button !== 0 || held) return;
    const i = pick(e, e.pointerType !== "mouse");
    if (i === null || i < 0 || seq?.i === i) return;
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    held = {
      i,
      id: e.pointerId,
      t: performance.now(),
      x: e.clientX,
      y: e.clientY,
      moved: false,
      touch: e.pointerType !== "mouse",
    };
    canvas.style.cursor = "grabbing";
    const b = bodies[i];
    if (physics && b) {
      physics.setMode(b, "held");
      b.target.copy(b.curr.p).setY(LIFT);
    }
    s.wake(2);
  };

  const onMove = (e: PointerEvent) => {
    if (!held || e.pointerId !== held.id) {
      if (e.pointerType === "mouse" && !seq) canvas.style.cursor = pick(e, false) !== null ? "grab" : "";
      return;
    }
    if (Math.hypot(e.clientX - held.x, e.clientY - held.y) > 7) held.moved = true;
    const b = bodies[held.i];
    if (!physics || !b) return;
    toNdc(e);
    if (!ray.ray.intersectPlane(plane, hit)) return;
    // On touch, carry the tile a little above the finger so it stays visible.
    if (held.touch) hit.z -= 0.03;
    // "Over the Mac mini" is judged where the pointer meets the lid, as the eye judges it.
    const m = miniPos();
    const d = ray.ray.intersectPlane(topPlane, onTop) ? Math.hypot(onTop.x - m.x, onTop.z - m.z) : 1;
    const near = Math.min(d, Math.hypot(hit.x - m.x, hit.z - m.z));
    setHover(near < 0.09);
    // A magnet near the Mac mini: the tile slides over the lid.
    if (near < 0.09) hit.lerp(new THREE.Vector3(m.x, LIFT, m.z), 0.55 * (1 - near / 0.09) + 0.2);
    b.target.copy(hit);
    s.wake(1.5);
  };

  const onUp = (e: PointerEvent) => {
    if (!held || e.pointerId !== held.id) return;
    const { i, t, moved } = held;
    held = null;
    canvas.style.cursor = "";
    const tap = !moved && performance.now() - t < 320;
    const over = hover;
    const b = bodies[i];
    const app = s.apps[i];
    if ((tap || over || s.reduced || !physics) && app) {
      setHover(false);
      if (tap || over) dockIndex(i);
      else if (physics && b) physics.setMode(b, "free");
      return;
    }
    if (physics && b) physics.setMode(b, "free");
    s.wake(3);
  };

  // A touch that starts on a tile must not scroll the page; elsewhere the page scrolls as usual.
  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0];
    if (t && e.touches.length === 1 && pick(t, true) !== null) e.preventDefault();
  };

  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointercancel", onUp);
  canvas.addEventListener("touchstart", onTouchStart, { passive: false });

  return {
    relayout(turned) {
      // Before the opening there is nothing on the desk; after it, a rotation re-deals the landed tiles.
      if (!turned || !begun) return;
      tiles.forEach((_, i) => {
        if (released[i]) spawn(i, false);
      });
      s.wake(3);
    },
    begin(now) {
      if (begun) return;
      begun = true;
      physics = s.physics;
      const gap = s.reduced || !physics ? 0 : STAGGER;
      tiles.forEach((_, i) => {
        releaseAt[i] = clock + i * gap;
      });
      autoAt = now + (s.reduced ? 600 : (tiles.length * gap + 1.7) * 1000);
      s.wake(3);
    },
    update(dt, now) {
      clock += dt;
      // The opening drop: each tile appears above its spot (scaling in over a few frames) and falls.
      let dropping = false;
      tiles.forEach((t, i) => {
        if (!released[i] && clock >= (releaseAt[i] as number)) {
          released[i] = true;
          spawn(i, true);
          t.group.visible = true;
          t.shadow.visible = true;
        }
        const age = clock - (releaseAt[i] as number);
        if (released[i] && age < GROW + 0.05) {
          t.group.scale.setScalar(0.7 + 0.3 * easeOut(clamp01(age / GROW)));
          dropping = true;
        }
        if (begun && !released[i]) dropping = true;
      });
      if (autoAt && now >= autoAt && tiles.length) {
        autoAt = 0;
        const first = wanted ?? (o.initial ? s.apps.findIndex((a) => a.slug === o.initial) : -1);
        wanted = null;
        dockIndex(first >= 0 ? first : Math.floor(rand() * tiles.length));
      }
      runSeq(dt);
      let busy = !!held || !!seq || hover || flare > 0.02 || dropping;
      const world = physics;
      if (world) {
        const alpha = world.advance(dt, now, (_b, f) => s.sound.clack(f));
        busy = busy || world.awake();
        tiles.forEach((t, i) => {
          const b = bodies[i];
          if (!b) return;
          world.pose(b, alpha, tmpP, tmpQ);
          t.group.position.copy(tmpP);
          t.group.quaternion.copy(tmpQ);
          if (b.mode === "free" && (tmpP.y < -0.15 || !Number.isFinite(tmpP.y))) spawn(i, false);
          // A tile that settles glass-down flips itself over after a beat (its icon must face up).
          if (b.mode === "free" && world.speed(b) < 0.03 && UP.clone().applyQuaternion(tmpQ).y < -0.4) {
            if (!b.lastClack || now - b.lastClack > 900) {
              b.lastClack = now;
              world.kick(b, new THREE.Vector3(0, 0.95, 0), new THREE.Vector3((rand() < 0.5 ? -1 : 1) * 15, 0, 0));
            }
          }
          // A tile thrown onto the Mac mini that comes to rest there docks itself.
          const m = miniPos();
          if (
            b.mode === "free" &&
            !seq &&
            tmpP.y > MINI_TOP &&
            Math.abs(tmpP.x - m.x) < 0.07 &&
            Math.abs(tmpP.z - m.z) < 0.07 &&
            world.speed(b) < 0.2
          )
            dockIndex(i);
          // One that comes to rest in front of the tile-safe area (on portrait phones: under the card) hops back
          // onto the mat, so no tile is ever lost behind the card.
          else if (
            b.mode === "free" &&
            tmpP.y < MINI_TOP &&
            world.speed(b) < 0.03 &&
            (!b.lastClack || now - b.lastClack > 900) &&
            ndcY.copy(tmpP).project(camera).y < s.layout.safe.bottom - 0.03
          ) {
            b.lastClack = now;
            popOff(i);
          }
        });
      }
      // Shadows, glow and the LED.
      const m = miniPos();
      tiles.forEach((t, i) => {
        const p = t.group.position;
        const onMini = Math.abs(p.x - m.x) < 0.07 && Math.abs(p.z - m.z) < 0.07 && p.y > MINI_TOP;
        const floor = onMini ? MINI_TOP + 0.0008 : 0.0031;
        const h = Math.max(0, p.y - TILE_H / 2 - floor);
        t.shadow.position.set(p.x, floor, p.z);
        t.shadow.scale.setScalar(1 + h * 3);
        t.setShadow(clamp01(1 - h / 0.22));
        t.setGlow(seq?.i === i && seq.phase === "hold" ? 1 : focused === i ? 0.7 : held?.i === i ? 0.3 : 0);
      });
      flare = Math.max(0, flare - dt * 0.9);
      const breath = 0.16 + 0.1 * (Math.sin(clock * 1.7) + 1);
      s.mini.setLed(Math.max(breath, hover ? 0.7 : 0, flare), 0xf4f7ff);
      s.halo.color.set(flare > 0.05 ? flareTint : "#f4f7ff");
      s.halo.opacity = (hover ? 0.22 : 0) + flare * 0.5;
      return busy;
    },
    dock(slug) {
      const i = s.apps.findIndex((a) => a.slug === slug);
      if (i < 0) return;
      if (!released.every(Boolean)) {
        // Still dropping: dock it as soon as the opening hands over.
        wanted = i;
        return;
      }
      autoAt = 0;
      dockIndex(i);
    },
    eject() {
      if (seq) {
        const i = seq.i;
        seq = null;
        popOff(i);
      }
      if (booted) boot(null);
    },
    focus(i) {
      focused = i;
      s.wake(1);
    },
    tilePosition: (i) => (i === -1 ? miniPos() : released[i] ? (tiles[i]?.group.position ?? null) : null),
    dispose() {
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointercancel", onUp);
      canvas.removeEventListener("touchstart", onTouchStart);
    },
  };
}
