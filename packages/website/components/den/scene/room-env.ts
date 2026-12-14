import * as THREE from "three";
import type { WindowLayer } from "./textures.ts";

/**
 * The environment the metal reflects, built from the real stills and prefiltered with PMREM (one per time of day).
 * Seen from the Mac mini at the origin:
 *   - behind it (-z): the window with the three W1/W2 layers at full strength, and the city wrapped round the back
 *     half on a cylinder, so the side walls of the machine pick up skyline at grazing angles;
 *   - left, right, behind the camera: blurred E-stills as dim coloured light from the rest of the room;
 *   - above: a soft ceiling bounce and two thin strips, which draw the crisp lines along the bevels.
 * A dark floor keeps the underside darker than the walls.
 */

export interface EnvInput {
  window: Record<WindowLayer, THREE.Texture>;
  walnut: THREE.Texture;
  worlds: THREE.Texture[];
  dawn: boolean;
  /** Window opening, metres (same as the room's). */
  rect: { x0: number; x1: number; y0: number; y1: number; z: number };
}

/** Night plates lean green; a slight magenta trim keeps the reflected metal silver rather than olive. */
const NIGHT_TRIM = new THREE.Color(1.04, 0.9, 0.98);

function basic(map: THREE.Texture | null, gain: number | THREE.Color, transparent = false) {
  const m = new THREE.MeshBasicMaterial({ map, transparent, depthWrite: !transparent, side: THREE.DoubleSide });
  if (typeof gain === "number") m.color.setScalar(gain);
  else m.color.copy(gain);
  return m;
}

/** Inside-out shell with a vertical gradient: dark floor, dim walls, a lighter ceiling. */
function shell(floor: THREE.Color, wall: THREE.Color, ceiling: THREE.Color): THREE.Mesh {
  const g = new THREE.SphereGeometry(6, 48, 24);
  const pos = g.getAttribute("position");
  const col = new Float32Array(pos.count * 3);
  const c = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i) / 6;
    if (y < 0) c.copy(wall).lerp(floor, Math.min(1, -y * 3));
    else c.copy(wall).lerp(ceiling, Math.min(1, y * 1.4));
    col.set([c.r, c.g, c.b], i * 3);
  }
  g.setAttribute("color", new THREE.BufferAttribute(col, 3));
  return new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide }));
}

export function envScene({ window: tex, walnut, worlds, dawn, rect }: EnvInput): THREE.Scene {
  const s = new THREE.Scene();
  s.add(
    dawn
      ? shell(new THREE.Color(0.01, 0.01, 0.012), new THREE.Color(0.07, 0.07, 0.085), new THREE.Color(0.2, 0.2, 0.24))
      : shell(
          new THREE.Color(0.003, 0.003, 0.003),
          new THREE.Color(0.03, 0.028, 0.03),
          new THREE.Color(0.09, 0.09, 0.1),
        ),
  );

  // The city round the back half: the skyline plate on a 200-degree cylinder.
  const sky = new THREE.Mesh(
    new THREE.CylinderGeometry(4, 4, 3.4, 96, 1, true, Math.PI * 0.45, Math.PI * 1.1),
    basic(tex.far, dawn ? new THREE.Color().setScalar(2.4) : NIGHT_TRIM.clone().multiplyScalar(2.6)),
  );
  (sky.material as THREE.Material).side = THREE.BackSide;
  sky.position.y = 0.3;
  s.add(sky);

  // The window itself, brighter: all three layers at the opening.
  const w = rect.x1 - rect.x0;
  const h = rect.y1 - rect.y0;
  const cy = (rect.y0 + rect.y1) / 2;
  const gain = dawn ? 5 : 6;
  for (const [layer, dz] of [
    ["far", -0.06],
    ["mid", -0.04],
    ["near", -0.02],
  ] as const) {
    const p = new THREE.Mesh(
      new THREE.PlaneGeometry(w * 1.4, w * 1.4 * (9 / 16)),
      basic(tex[layer], dawn ? new THREE.Color().setScalar(gain) : NIGHT_TRIM.clone().multiplyScalar(gain), true),
    );
    p.position.set(0, cy + 0.1, rect.z + dz);
    p.renderOrder = layer === "far" ? 0 : layer === "mid" ? 1 : 2;
    s.add(p);
  }
  // Dark window frame and mullion over the city, so the reflection reads as a window, not a screen.
  const frame = basic(null, 0.001);
  for (const [fw, fh, x, y] of [
    [w + 0.1, 0.05, 0, rect.y0],
    [w + 0.1, 0.05, 0, rect.y1],
    [0.05, h, rect.x0, cy],
    [0.05, h, rect.x1, cy],
    [0.04, h, 0.18, cy],
  ] as const) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(fw, fh), frame);
    m.position.set(x, y, rect.z + 0.01);
    m.renderOrder = 3;
    s.add(m);
  }

  // The desk the machine stands on (its centre is the env origin, the desk 25 mm below): a glossy walnut plane over
  // a mirrored copy of the window. At the grazing angles of the side walls this is most of what they reflect.
  const deskY = -0.026;
  for (const [layer, dz] of [
    ["far", -0.06],
    ["mid", -0.04],
    ["near", -0.02],
  ] as const) {
    const p = new THREE.Mesh(
      new THREE.PlaneGeometry(w * 1.4, w * 1.4 * (9 / 16)),
      basic(
        tex[layer],
        dawn ? new THREE.Color().setScalar(gain * 0.6) : NIGHT_TRIM.clone().multiplyScalar(gain * 0.6),
        true,
      ),
    );
    p.scale.y = -1;
    p.position.set(0, 2 * deskY - (cy + 0.1), rect.z + dz);
    p.renderOrder = layer === "far" ? 0 : layer === "mid" ? 1 : 2;
    s.add(p);
  }
  // Only the part behind the machine: in front of it the front face sees the room instead (a product-shot cheat).
  const deskMat = basic(walnut, dawn ? 0.5 : 0.3, true);
  deskMat.opacity = 0.3;
  const deskDepth = -0.08 - rect.z;
  const desk = new THREE.Mesh(new THREE.PlaneGeometry(2.6, deskDepth), deskMat);
  desk.rotation.x = -Math.PI / 2;
  desk.position.set(0, deskY, rect.z + deskDepth / 2);
  desk.renderOrder = 4;
  s.add(desk);

  // The rest of the room: blurred bay stills as soft coloured light (amber left, violet right, café green behind).
  const world = (i: number) => worlds[i] ?? null;
  const panels: [number, [number, number, number], number, number][] = [
    [0, [-1.8, 0.7, 0.2], 1.6, dawn ? 0.15 : 0.6],
    [6, [1.8, 0.6, 0.5], 1.6, dawn ? 0.15 : 0.55],
    [1, [0.6, 0.45, 2.2], 2.2, dawn ? 0.3 : 0.9],
  ];
  for (const [i, [x, y, z], size, g] of panels) {
    const p = new THREE.Mesh(new THREE.PlaneGeometry(size, size / 2), basic(world(i), g));
    p.position.set(x, y, z);
    p.lookAt(0, 0.05, 0);
    s.add(p);
  }

  // Ceiling bounce (soft, neutral) and two thin strips for the bevel lines.
  const ceil = new THREE.Mesh(
    new THREE.CircleGeometry(1.1, 48),
    basic(null, dawn ? new THREE.Color(0.55, 0.57, 0.66) : new THREE.Color(0.2, 0.2, 0.23)),
  );
  ceil.rotation.x = Math.PI / 2;
  ceil.position.set(0, 1.8, 0.2);
  const stripTop = new THREE.Mesh(
    new THREE.PlaneGeometry(2.4, 0.07),
    basic(null, dawn ? new THREE.Color(3, 3, 3.2) : new THREE.Color(5, 4.8, 4.6)),
  );
  stripTop.position.set(0, 1.4, -0.3);
  stripTop.lookAt(0, 0, 0);
  const stripSide = new THREE.Mesh(
    new THREE.PlaneGeometry(0.06, 1.8),
    basic(null, dawn ? new THREE.Color(2.4, 2.4, 2.6) : new THREE.Color(4, 3.5, 3)),
  );
  stripSide.position.set(1.5, 0.6, 1.1);
  stripSide.lookAt(0, 0.05, 0);
  const stripBack = new THREE.Mesh(
    new THREE.PlaneGeometry(0.05, 1.6),
    basic(null, dawn ? new THREE.Color(1.6, 1.7, 2) : new THREE.Color(1, 3, 3.2)),
  );
  stripBack.position.set(-1.4, 0.7, -0.4);
  stripBack.lookAt(0, 0.05, 0);
  // Behind the camera, at desk height: the city again (a second window across the room), so the front face carries
  // soft city light instead of reading as a dark panel.
  const back = new THREE.Mesh(
    new THREE.PlaneGeometry(3.6, 2.0),
    basic(tex.far, dawn ? new THREE.Color().setScalar(1.2) : NIGHT_TRIM.clone().multiplyScalar(1.6)),
  );
  back.position.set(-0.2, -0.25, 1.6);
  back.lookAt(0, 0, 0);
  s.add(back);
  // A big soft source up behind the camera (a lamp-lit wall): the front face gets a gradient instead of a void.
  const soft = new THREE.Mesh(
    new THREE.PlaneGeometry(2.2, 1.4),
    basic(null, dawn ? new THREE.Color(0.6, 0.62, 0.7) : new THREE.Color(0.32, 0.27, 0.22)),
  );
  soft.position.set(-0.9, 1.1, 1.9);
  soft.lookAt(0, 0.03, 0);
  s.add(ceil, stripTop, stripSide, stripBack, soft);
  return s;
}
