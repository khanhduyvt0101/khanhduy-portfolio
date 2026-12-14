import { texture, time, uniform, uv, vec2, vec3 } from "three/tsl";
import * as THREE from "three/webgpu";
import type { DayPart } from "../layout.ts";
import { roundRect, slab } from "./shapes.ts";

/**
 * The room around the desk: the walnut desk, a leather mat, the back wall with a window onto the Saigon skyline
 * (the plate for the time of day, rain on the glass), the warm desk lamp (the key light and
 * the only shadow caster), the cool window light and the room panorama for image-based lighting.
 */

export interface Light {
  lamp: number;
  window: number;
  windowColor: string;
  env: number;
  plate: number;
  exposure: number;
}

/** One warm practical, one cool window, deep shadow: tuned per time of day. */
export const LIGHT: Record<DayPart, Light> = {
  night: { lamp: 2.6, window: 0.5, windowColor: "#9fc6ff", env: 0.62, plate: 1.5, exposure: 1.0 },
  dawn: { lamp: 1.6, window: 1.1, windowColor: "#d8e2ff", env: 0.65, plate: 1.0, exposure: 1.0 },
  day: { lamp: 0.6, window: 2.0, windowColor: "#fff4e6", env: 0.85, plate: 0.95, exposure: 0.95 },
  dusk: { lamp: 2.0, window: 1.0, windowColor: "#ffb48a", env: 0.6, plate: 1.1, exposure: 1.0 },
};

export interface RoomTextures {
  walnut: THREE.Texture;
  leather: THREE.Texture | null;
  smudge: THREE.Texture | null;
  plate: THREE.Texture;
  rainNormal: THREE.Texture | null;
  rainMask: THREE.Texture | null;
}

export interface Room {
  group: THREE.Group;
  lamp: THREE.SpotLight;
  window: THREE.DirectionalLight;
  plateGain: { value: number };
  setPlate(t: THREE.Texture): void;
}

const WALL_Z = -0.62;
const OPEN = { x0: -1.25, x1: 1.25, y0: 0.075, y1: 1.35 };

export function createRoom(tex: RoomTextures, part: DayPart, high: boolean): Room {
  const group = new THREE.Group();
  group.name = "room";
  const L = LIGHT[part];

  // Desk: oiled walnut, its back edge against the wall.
  for (const t of [tex.walnut, tex.leather, tex.smudge]) if (t) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  tex.walnut.repeat.set(2.2, 1.1);
  const desk = new THREE.Mesh(
    new THREE.BoxGeometry(2.6, 0.04, 1.0),
    new THREE.MeshPhysicalMaterial({
      map: tex.walnut,
      // Oiled walnut under a satin finish: it picks up the city and the display as soft reflections.
      roughness: 0.42,
      clearcoat: 0.3,
      clearcoatRoughness: 0.2,
      color: 0xa08672,
    }),
  );
  desk.position.set(0, -0.02, WALL_Z + 0.5);
  desk.receiveShadow = true;
  group.add(desk);

  // Leather desk mat under the tiles.
  if (tex.leather) tex.leather.repeat.set(3, 1.4);
  const mat = new THREE.Mesh(
    slab(roundRect(0.86, 0.38, 0.018), 0.0028, 0.0008, 2),
    new THREE.MeshPhysicalMaterial({
      map: tex.leather,
      color: tex.leather ? 0xffffff : 0x17161a,
      roughness: 0.62,
      sheen: 0.5,
      sheenRoughness: 0.5,
      sheenColor: new THREE.Color("#3a2c22"),
    }),
  );
  mat.name = "mat";
  mat.receiveShadow = true;
  group.add(mat);

  // Back wall with the window opening, a sill and two mullions.
  const wallMat = new THREE.MeshStandardMaterial({ color: 0x1a1a1d, roughness: 0.92 });
  const pieces: [number, number, number, number][] = [
    [-3, OPEN.x0, -0.5, 2.5],
    [OPEN.x1, 3, -0.5, 2.5],
    [OPEN.x0, OPEN.x1, OPEN.y1, 2.5],
    [OPEN.x0, OPEN.x1, -0.5, OPEN.y0],
  ];
  for (const [x0, x1, y0, y1] of pieces) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(x1 - x0, y1 - y0), wallMat);
    m.position.set((x0 + x1) / 2, (y0 + y1) / 2, WALL_Z);
    m.receiveShadow = true;
    group.add(m);
  }
  const frameMat = new THREE.MeshStandardMaterial({ color: 0x0b0c0e, roughness: 0.45, metalness: 0.6 });
  const sill = new THREE.Mesh(new THREE.BoxGeometry(OPEN.x1 - OPEN.x0 + 0.08, 0.025, 0.07), frameMat);
  sill.position.set(0, OPEN.y0 - 0.005, WALL_Z + 0.02);
  group.add(sill);
  for (const x of [-0.62, 0.62]) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.024, OPEN.y1 - OPEN.y0, 0.05), frameMat);
    m.position.set(x, (OPEN.y0 + OPEN.y1) / 2, WALL_Z - 0.01);
    group.add(m);
  }

  // The city beyond the glass. The plate stands two metres behind the window and is scaled up to match, so the
  // skyline sits at eye height above the display and parallaxes like a real view. The glass is wet on every tier:
  // static drops refract the city, and stretched drops slide down slowly as streaks (cheap: two texture reads).
  const plateGain = uniform(L.plate);
  const direct = texture(tex.plate);
  const plateNodes = [direct];
  const windowMat = new THREE.MeshBasicNodeMaterial();
  const haze = vec3(0.05, 0.075, 0.1);
  if (tex.rainNormal && tex.rainMask) {
    for (const t of [tex.rainNormal, tex.rainMask]) t.wrapS = t.wrapT = THREE.RepeatWrapping;
    const rainUv = uv().mul(vec2(11, 6.2));
    const n = texture(tex.rainNormal, rainUv).xy.mul(2).sub(1);
    const wet = texture(tex.rainMask, rainUv).r;
    const streakUv = uv()
      .mul(vec2(16, 1.6))
      .add(vec2(0, time.mul(0.045)));
    const streak = texture(tex.rainMask, streakUv).r.mul(0.8);
    const water = wet.max(streak);
    const offset = n
      .mul(wet)
      .mul(0.006)
      .add(vec2(0, streak.mul(0.004)));
    const refracted = texture(tex.plate, uv().add(offset));
    plateNodes.push(refracted);
    // Water lifts the light it gathers, the glass carries a faint cool haze, drop edges catch a cool sheen.
    windowMat.colorNode = refracted.rgb
      .mul(plateGain)
      .mul(water.mul(0.35).add(1))
      .add(haze.mul(water.oneMinus().mul(0.5).add(0.5)))
      .add(vec3(0.03, 0.05, 0.06).mul(n.y.abs().mul(wet)));
  } else {
    windowMat.colorNode = direct.rgb.mul(plateGain).add(haze.mul(0.5));
  }
  const plate = new THREE.Mesh(new THREE.PlaneGeometry(7.2, 7.2 * (9 / 16)), windowMat);
  plate.position.set(0, -0.1, WALL_Z - 2.0);
  group.add(plate);

  // Key light: a warm desk lamp off to the left, the only shadow caster.
  const lamp = new THREE.SpotLight(0xffc596, L.lamp, 4, 0.5, 0.9, 1.2);
  lamp.position.set(-0.75, 0.85, 0.35);
  lamp.target.position.set(-0.05, 0, 0.05);
  lamp.castShadow = high;
  lamp.shadow.mapSize.set(2048, 2048);
  lamp.shadow.bias = -0.0004;
  lamp.shadow.normalBias = 0.0015;
  lamp.shadow.radius = 4;
  lamp.shadow.camera.near = 0.3;
  lamp.shadow.camera.far = 2.5;
  group.add(lamp, lamp.target);

  // The window: soft cool light from behind the display.
  const windowLight = new THREE.DirectionalLight(L.windowColor, L.window);
  // High above the window: its mirror highlight on the satin desk and the tile glass falls below the frame
  // (a low light from behind made a blown-out hotspot on the front of the desk).
  windowLight.position.set(0.3, 2.6, -0.9);
  group.add(windowLight);

  return {
    group,
    lamp,
    window: windowLight,
    plateGain,
    setPlate(t) {
      for (const n of plateNodes) n.value = t;
    },
  };
}
