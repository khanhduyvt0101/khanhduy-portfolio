import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import { BAYS, type SceneTextures } from "./assets.ts";
import { baySide, bayZ, CORRIDOR } from "./camera-path.ts";
import { BAY_COUNT } from "./timeline.ts";
import { milledNormal } from "./textures.ts";

/**
 * Inside the LED: a milled-aluminium corridor. Instanced heatsink fins on the ceiling, bevelled wall panels
 * (instanced), LED strips along the floor, and seven bays: each a recess lit by its own world (E1-E7, used blurred,
 * as light), a rounded glass slab with the app's real screenshot, and a status LED driven by the live status.
 * Draw calls stay low: fins and panels are one instanced mesh each.
 */

export type LedState = "up" | "beta" | "down" | "unknown";
export const LED_STATE_COLOR: Record<LedState, string> = {
  up: "#4dff7a",
  beta: "#ffb020",
  down: "#ff3b3b",
  unknown: "#3a3d42",
};

export interface Corridor {
  scene: THREE.Scene;
  slabs: THREE.Group[];
  setLeds(states: LedState[]): void;
  update(time: number): void;
  dispose(): void;
}

const BAY_OPEN = 3.0;

export function createCorridor(renderer: THREE.WebGLRenderer, tex: SceneTextures): Corridor {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x010102);
  const { halfWidth: hw, height: H, exitZ } = CORRIDOR;
  const z0 = CORRIDOR.start + 2;
  const len = z0 - exitZ;
  const milled = milledNormal();
  milled.repeat.set(len / 1.5, 2);
  const alu = new THREE.MeshPhysicalMaterial({
    color: 0xb9bcc2,
    metalness: 1,
    roughness: 0.3,
    normalMap: milled,
    normalScale: new THREE.Vector2(0.25, 0.25),
  });
  const darkAlu = new THREE.MeshPhysicalMaterial({ color: 0x2a2c30, metalness: 1, roughness: 0.42 });

  // Floor: one long milled plate.
  const floor = new THREE.Mesh(new THREE.BoxGeometry(hw * 2, 0.1, len), alu);
  floor.position.set(0, -0.05, (z0 + exitZ) / 2);
  scene.add(floor);

  // Wall panels: bevelled boxes, skipping the bay openings.
  const panelW = 1.0;
  const panel = new RoundedBoxGeometry(0.12, H - 0.5, panelW - 0.03, 3, 0.02);
  const spots: THREE.Matrix4[] = [];
  for (const side of [-1, 1]) {
    for (let z = z0 - panelW / 2; z > exitZ; z -= panelW) {
      const inBay = Array.from({ length: BAY_COUNT }, (_, i) => i).some(
        (i) => baySide(i) === side && Math.abs(z - bayZ(i)) < BAY_OPEN / 2,
      );
      if (!inBay) spots.push(new THREE.Matrix4().makeTranslation(side * (hw + 0.06), (H - 0.5) / 2 + 0.05, z));
    }
  }
  const panels = new THREE.InstancedMesh(panel, alu, spots.length);
  spots.forEach((m, i) => panels.setMatrixAt(i, m));
  scene.add(panels);

  // Heatsink fins across the ceiling, and the cap above them.
  const finGap = 0.07;
  const finCount = Math.floor(len / finGap);
  const finMat = new THREE.MeshPhysicalMaterial({ color: 0xc4c7cc, metalness: 1, roughness: 0.34 });
  const fins = new THREE.InstancedMesh(new THREE.BoxGeometry(hw * 2 + 0.3, 0.32, 0.01), finMat, finCount);
  for (let i = 0; i < finCount; i++)
    fins.setMatrixAt(i, new THREE.Matrix4().makeTranslation(0, H - 0.16, z0 - i * finGap));
  const roof = new THREE.Mesh(new THREE.BoxGeometry(hw * 2 + 0.4, 0.05, len), darkAlu);
  roof.position.set(0, H + 0.02, (z0 + exitZ) / 2);
  scene.add(fins, roof);

  // LED strips: floor edges and a ceiling slot. HDR values above the bloom threshold.
  const strip = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.9, 3.2, 1.4), toneMapped: false });
  for (const side of [-1, 1]) {
    const s = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.012, len), strip);
    s.position.set(side * (hw - 0.03), 0.008, (z0 + exitZ) / 2);
    scene.add(s);
  }
  const slot = new THREE.Mesh(
    new THREE.BoxGeometry(0.12, 0.01, len),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(3, 3.1, 3.3), toneMapped: false }),
  );
  slot.position.set(0, H - 0.33, (z0 + exitZ) / 2);
  scene.add(slot);
  // The slot's light: long rect lights pointing down (soft streaks on the milled floor and panels).
  for (let k = 0; k < 4; k++) {
    const l = new THREE.RectAreaLight(0xdfe8ff, 5, 0.12, len / 4);
    l.position.set(0, H - 0.34, z0 - (len / 4) * (k + 0.5));
    l.rotation.x = -Math.PI / 2;
    scene.add(l);
  }

  // The exit: a bright opening at the end (dawn white-out).
  const exit = new THREE.Mesh(
    new THREE.PlaneGeometry(hw * 2, H),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(9, 8.6, 8.2), toneMapped: false }),
  );
  exit.position.set(0, H / 2, exitZ - 0.6);
  // The way in: dark wall behind the start.
  const back = new THREE.Mesh(new THREE.PlaneGeometry(hw * 2, H), darkAlu);
  back.position.set(0, H / 2, z0);
  back.rotation.y = Math.PI;
  scene.add(exit, back);

  // Bays.
  const slabs: THREE.Group[] = [];
  const ledMats: THREE.MeshBasicMaterial[] = [];
  const glass = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    metalness: 0,
    roughness: 0.04,
    transmission: 1,
    thickness: 0.04,
    ior: 1.5,
    dispersion: 0.4,
    specularIntensity: 1,
    envMapIntensity: 1.2,
  });
  BAYS.forEach((bay, i) => {
    const s = baySide(i);
    const z = bayZ(i);
    const depth = 1.0;
    const backX = s * (hw + depth);
    // Recess: back wall carrying the world (blurred: a tiny mip), side cheeks and a sill.
    const world = tex.worlds[i] as THREE.Texture;
    const worldMat = new THREE.MeshBasicMaterial({ map: world, toneMapped: true });
    worldMat.color.setScalar(1.6);
    const backWall = new THREE.Mesh(new THREE.PlaneGeometry(BAY_OPEN, H - 0.5), worldMat);
    backWall.position.set(backX, (H - 0.5) / 2 + 0.05, z);
    backWall.rotation.y = -s * (Math.PI / 2);
    scene.add(backWall);
    for (const dz of [-1, 1]) {
      const cheek = new THREE.Mesh(new THREE.BoxGeometry(depth, H - 0.5, 0.06), darkAlu);
      cheek.position.set(s * (hw + depth / 2), (H - 0.5) / 2 + 0.05, z + (dz * BAY_OPEN) / 2);
      scene.add(cheek);
    }
    const light = new THREE.PointLight(new THREE.Color(bay.world[1]), 6, 6, 2);
    light.position.set(s * (hw + 0.5), 1.6, z);
    scene.add(light);

    // Slab: rounded glass box carrying the screenshot, turned towards the incoming camera.
    const shot = tex.shots[i] as THREE.Texture;
    const img = shot.image as { width?: number; height?: number } | undefined;
    const aspect = img?.width && img.height ? img.width / img.height : bay.landscape ? 1.6 : 0.46;
    const h = aspect >= 1 ? 1.0 : 1.5;
    const w = h * aspect;
    const group = new THREE.Group();
    const box = new THREE.Mesh(new RoundedBoxGeometry(w + 0.08, h + 0.08, 0.05, 4, 0.03), glass);
    const screenMat = new THREE.MeshBasicMaterial({ map: shot, toneMapped: true });
    screenMat.color.setScalar(1.35);
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(w, h), screenMat);
    screen.position.z = -0.028;
    const led = new THREE.MeshBasicMaterial({ color: 0x000000, toneMapped: false });
    ledMats.push(led);
    const ledDot = new THREE.Mesh(new THREE.SphereGeometry(0.018, 16, 12), led);
    ledDot.position.set(0, -h / 2 - 0.16, 0);
    group.add(screen, box, ledDot);
    // Out in front of the opening, so the near cheek never cuts the screenshot.
    group.position.set(s * (hw - 0.2), CORRIDOR.eye - 0.05, z - 0.25);
    group.scale.setScalar(0.85);
    // Face across the corridor, turned 30 degrees towards the camera that comes from +z.
    group.rotation.y = s > 0 ? -Math.PI / 2 + Math.PI / 6 : Math.PI / 2 - Math.PI / 6;
    scene.add(group);
    slabs.push(group);
  });

  // Reflections: the corridor itself, seen from its middle.
  // Plus brighter stand-ins that only the reflections see: long ceiling softboxes and a glow per bay.
  const extras = new THREE.Group();
  const soft = new THREE.MeshBasicMaterial({ color: new THREE.Color(1.6, 1.65, 1.8), side: THREE.DoubleSide });
  for (const x of [-0.9, 0.9]) {
    const box = new THREE.Mesh(new THREE.PlaneGeometry(0.5, len), soft);
    box.rotation.x = Math.PI / 2;
    box.position.set(x, H - 0.05, (z0 + exitZ) / 2);
    extras.add(box);
  }
  BAYS.forEach((bay, i) => {
    const glow = new THREE.Mesh(
      new THREE.PlaneGeometry(2.4, 1.6),
      // The bay's own still (E1-E7) as the light the metal reflects, tinted towards its key colour.
      new THREE.MeshBasicMaterial({
        map: tex.worlds[i] ?? null,
        color: new THREE.Color(bay.world[1]).lerp(new THREE.Color(1, 1, 1), 0.6).multiplyScalar(3),
        side: THREE.DoubleSide,
      }),
    );
    glow.position.set(baySide(i) * (hw + 0.2), 1.3, bayZ(i));
    glow.rotation.y = Math.PI / 2;
    extras.add(glow);
  });
  const floorGlow = new THREE.Mesh(
    new THREE.PlaneGeometry(hw * 2, len),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(0.05, 0.06, 0.07), side: THREE.DoubleSide }),
  );
  floorGlow.rotation.x = -Math.PI / 2;
  floorGlow.position.set(0, 0.01, (z0 + exitZ) / 2);
  extras.add(floorGlow);
  scene.add(extras);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const env = pmrem.fromScene(scene, 0.03, 0.05, 80, { size: 256, position: new THREE.Vector3(0, CORRIDOR.eye, -20) });
  pmrem.dispose();
  scene.remove(extras);
  scene.environment = env.texture;
  scene.environmentIntensity = 0.9;

  const ledColor = new THREE.Color();
  return {
    scene,
    slabs,
    setLeds(states) {
      ledMats.forEach((m, i) => {
        const st = states[i] ?? "unknown";
        m.color.copy(ledColor.set(LED_STATE_COLOR[st])).multiplyScalar(st === "unknown" ? 1 : 30);
      });
    },
    update(_time) {},
    dispose() {
      env.dispose();
    },
  };
}
