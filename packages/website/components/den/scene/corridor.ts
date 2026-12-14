import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import { BAYS, type SceneTextures } from "./assets.ts";
import { mirrorMaterial, screenMaterial, shaftMaterial, worldMaterial } from "./bay-materials.ts";
import { baySide, bayZ, CORRIDOR } from "./camera-path.ts";
import { BAY_COUNT } from "./timeline.ts";
import { brushedNormal } from "./textures.ts";

/**
 * Inside the LED: a brushed-aluminium corridor with seven bays, each its own world. The bay nearest the camera
 * owns the light: a travelling rig (key spot, the world's glow, a rim strip) moves to it and takes its colours, the
 * fog and the floor strips follow, and the metal reflects an environment captured in that bay. Each bay: its world
 * (E1-E7) blurred deep in a recess, light shafts falling out of it, a glass slab with the real screenshot (sharp, full
 * contrast, see `bay-materials.ts`), the app icon, a status LED and the screenshot's soft reflection on the floor.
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
  update(time: number, eye: THREE.Vector3): void;
  dispose(): void;
}

const BAY_OPEN = 3.0;
const DEPTH = 1.7;

/** One light rig: it sits on the bay that owns it this frame. */
interface Rig {
  key: THREE.SpotLight;
  glow: THREE.RectAreaLight;
  rim: THREE.RectAreaLight;
}

export function createCorridor(renderer: THREE.WebGLRenderer, tex: SceneTextures): Corridor {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const fog = new THREE.FogExp2(0x000000, 0.055);
  scene.fog = fog;
  const { halfWidth: hw, height: H, exitZ } = CORRIDOR;
  const z0 = CORRIDOR.start + 2;
  const len = z0 - exitZ;
  const midZ = (z0 + exitZ) / 2;
  const disposables: { dispose(): void }[] = [];

  const brushed = brushedNormal();
  brushed.wrapS = brushed.wrapT = THREE.RepeatWrapping;
  const brushedAlu = (color: number, roughness: number, repeat: [number, number]) => {
    const n = brushed.clone();
    n.repeat.set(...repeat);
    n.needsUpdate = true;
    return new THREE.MeshPhysicalMaterial({
      color,
      metalness: 1,
      roughness,
      normalMap: n,
      normalScale: new THREE.Vector2(0.35, 0.35),
      anisotropy: 0.85,
      anisotropyRotation: 0,
      clearcoat: 0.15,
      clearcoatRoughness: 0.3,
    });
  };
  const wallMat = brushedAlu(0xc9ccd2, 0.26, [1, 6]);
  const floorMat = brushedAlu(0x55585e, 0.34, [len / 2, 2]);
  wallMat.envMapIntensity = 2.2;
  const darkAlu = new THREE.MeshPhysicalMaterial({ color: 0x1b1c20, metalness: 1, roughness: 0.38 });
  // The floor marks the stencil: the screenshot reflections only land on it.
  Object.assign(floorMat, {
    stencilWrite: true,
    stencilRef: 1,
    stencilFunc: THREE.AlwaysStencilFunc,
    stencilZPass: THREE.ReplaceStencilOp,
  });

  const floor = new THREE.Mesh(new THREE.BoxGeometry(hw * 2 + 2 * DEPTH, 0.1, len), floorMat);
  floor.position.set(0, -0.05, midZ);
  floor.renderOrder = -2;
  scene.add(floor);

  // Wall panels: bevelled brushed plates, skipping the bay openings (one instanced mesh).
  const panelW = 1.0;
  const panel = new RoundedBoxGeometry(0.12, H - 0.5, panelW - 0.04, 3, 0.025);
  const spots: THREE.Matrix4[] = [];
  for (const side of [-1, 1]) {
    for (let z = z0 - panelW / 2; z > exitZ; z -= panelW) {
      const inBay = Array.from({ length: BAY_COUNT }, (_, i) => i).some(
        (i) => baySide(i) === side && Math.abs(z - bayZ(i)) < BAY_OPEN / 2,
      );
      if (!inBay) spots.push(new THREE.Matrix4().makeTranslation(side * (hw + 0.06), (H - 0.5) / 2 + 0.05, z));
    }
  }
  const panels = new THREE.InstancedMesh(panel, wallMat, spots.length);
  spots.forEach((m, i) => panels.setMatrixAt(i, m));
  scene.add(panels);

  // Heatsink fins across the ceiling: thin, bright-edged, they catch the rim light of each bay.
  const finGap = 0.075;
  const finCount = Math.floor(len / finGap);
  const finMat = new THREE.MeshPhysicalMaterial({ color: 0xd4d7dc, metalness: 1, roughness: 0.2, anisotropy: 0.6 });
  const fins = new THREE.InstancedMesh(new THREE.BoxGeometry(hw * 2 + 2 * DEPTH, 0.34, 0.012), finMat, finCount);
  for (let i = 0; i < finCount; i++)
    fins.setMatrixAt(i, new THREE.Matrix4().makeTranslation(0, H - 0.17, z0 - i * finGap));
  const roof = new THREE.Mesh(new THREE.BoxGeometry(hw * 2 + 2 * DEPTH + 0.2, 0.05, len), darkAlu);
  roof.position.set(0, H + 0.02, midZ);
  scene.add(fins, roof);

  // Floor strips: thin HDR lines that take the colour of the bay that owns the light.
  const strip = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false, fog: false });
  for (const side of [-1, 1]) {
    const s = new THREE.Mesh(new THREE.BoxGeometry(0.014, 0.01, len), strip);
    s.position.set(side * (hw - 0.03), 0.006, midZ);
    scene.add(s);
  }

  // Grazing lights along the foot of each wall: they rake the brushed panels so the streaks read.
  const grazers = [-1, 1].map((side) => {
    const g = new THREE.RectAreaLight(0xffffff, 0, 0.08, len);
    g.position.set(side * (hw - 0.05), 0.02, midZ);
    g.lookAt(side * (hw + 1), 1.2, midZ);
    scene.add(g);
    return g;
  });

  // The exit at the far end (dawn white-out) and the dark wall behind the way in.
  // It only lights up as the camera nears the end: seen from the bays it would bloom into a white blob.
  // Fogged, so from far away it dissolves into the haze instead of a black rectangle.
  const exitMat = new THREE.MeshBasicMaterial({ color: 0x000000, toneMapped: false, fog: true });
  const exit = new THREE.Mesh(new THREE.PlaneGeometry(hw * 2, H), exitMat);
  exit.position.set(0, H / 2, exitZ - 0.6);
  const back = new THREE.Mesh(new THREE.PlaneGeometry(hw * 2, H), darkAlu);
  back.position.set(0, H / 2, z0);
  back.rotation.y = Math.PI;
  scene.add(exit, back);

  // Bays.
  const slabs: THREE.Group[] = [];
  const mirrors: { mesh: THREE.Mesh; source: THREE.Object3D }[] = [];
  const ledMats: THREE.MeshBasicMaterial[] = [];
  const shafts: THREE.ShaderMaterial[] = [];
  const keys = BAYS.map((b) => new THREE.Color(b.world[1]));
  const accents = BAYS.map((b) => new THREE.Color(b.accent));
  BAYS.forEach((bay, i) => {
    const s = baySide(i);
    const z = bayZ(i);
    const key = keys[i] as THREE.Color;
    const accent = accents[i] as THREE.Color;
    const backX = s * (hw + DEPTH);
    // Recess: the world deep inside, dark cheeks, a lid and a sill that hide its edges.
    const worldPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(BAY_OPEN + 1.4, H + 0.4),
      worldMaterial(tex.worlds[i] as THREE.Texture, key.clone(), 2.2),
    );
    worldPlane.position.set(backX, H / 2, z);
    worldPlane.rotation.y = -s * (Math.PI / 2);
    scene.add(worldPlane);
    for (const dz of [-1, 1]) {
      const cheek = new THREE.Mesh(new THREE.BoxGeometry(DEPTH, H, 0.08), darkAlu);
      cheek.position.set(s * (hw + DEPTH / 2), H / 2, z + (dz * BAY_OPEN) / 2);
      scene.add(cheek);
    }
    const lid = new THREE.Mesh(new THREE.BoxGeometry(DEPTH, 0.06, BAY_OPEN), darkAlu);
    lid.position.set(s * (hw + DEPTH / 2), H - 0.38, z);
    scene.add(lid);

    // Light shafts falling out of the bay across the corridor floor (seeded per bay: each world has its own angle).
    const rnd = (k: number) => Math.abs(Math.sin((i + 1) * 12.9898 + k * 78.233) * 43758.5453) % 1;
    for (let k = 0; k < 3; k++) {
      const top = new THREE.Vector3(s * (hw + 0.5 + rnd(k) * 0.6), H - 0.45, z + (rnd(k + 3) - 0.5) * 1.2);
      const bottom = new THREE.Vector3(-s * (0.2 + rnd(k + 6) * 0.9), 0, top.z - 0.4 - rnd(k + 9) * 0.8);
      const length = top.distanceTo(bottom);
      const width = 0.5 + rnd(k + 12) * 0.9;
      const mat = shaftMaterial(k === 1 ? accent.clone() : key.clone(), 0.1 + rnd(k + 15) * 0.08, i * 7 + k);
      shafts.push(mat);
      const sheet = new THREE.Mesh(new THREE.PlaneGeometry(width, length), mat);
      sheet.position.copy(top).add(bottom).multiplyScalar(0.5);
      // Plane's +y runs from bottom to top; its face turns to the corridor's axis.
      const yAxis = new THREE.Vector3().subVectors(top, bottom).normalize();
      const xAxis = new THREE.Vector3(0, 0, 1).cross(yAxis).normalize();
      if (xAxis.lengthSq() < 1e-6) xAxis.set(1, 0, 0);
      const zAxis = new THREE.Vector3().crossVectors(xAxis, yAxis);
      sheet.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(zAxis.clone().negate(), yAxis, xAxis));
      sheet.renderOrder = 2;
      scene.add(sheet);
    }

    // Slab: a glass block, the screenshot inlaid on its face, the icon and the LED below it.
    const shot = tex.shots[i] as THREE.Texture;
    const img = shot.image as { width?: number; height?: number } | undefined;
    const aspect = img?.width && img.height ? img.width / img.height : bay.landscape ? 1.6 : 0.46;
    const h = aspect >= 1 ? 1.0 : 1.45;
    const w = h * aspect;
    const pad = 0.07;
    const depth = 0.07;
    const glass = new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      metalness: 0,
      roughness: 0.03,
      transmission: 1,
      thickness: 0.25,
      ior: 1.52,
      dispersion: 0.6,
      attenuationColor: key.clone().lerp(new THREE.Color(1, 1, 1), 0.6),
      attenuationDistance: 0.6,
      specularIntensity: 1,
      clearcoat: 1,
      clearcoatRoughness: 0.02,
      envMapIntensity: 1.6,
    });
    disposables.push(glass);
    const group = new THREE.Group();
    const box = new THREE.Mesh(new RoundedBoxGeometry(w + pad * 2, h + pad * 2 + 0.22, depth, 6, 0.035), glass);
    box.position.y = -0.11;
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(w, h), screenMaterial(shot));
    screen.position.z = depth / 2 + 0.002;
    const icon = tex.icons[i] as THREE.Texture;
    const iconMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.13, 0.13), screenMaterial(icon, 0.03, 1));
    iconMesh.position.set(-w / 2 + 0.065, -h / 2 - 0.12, depth / 2 + 0.002);
    const led = new THREE.MeshBasicMaterial({ color: 0x000000, toneMapped: false, fog: false });
    ledMats.push(led);
    const ledDot = new THREE.Mesh(new THREE.SphereGeometry(0.016, 16, 12), led);
    ledDot.position.set(w / 2 - 0.03, -h / 2 - 0.12, depth / 2 + 0.01);
    group.add(box, screen, iconMesh, ledDot);
    group.position.set(s * (hw - 0.15), CORRIDOR.eye - 0.02, z - 0.2);
    group.scale.setScalar(0.85);
    // Face across the corridor, turned 30 degrees towards the camera that comes from +z.
    group.rotation.y = s > 0 ? -Math.PI / 2 + Math.PI / 6 : Math.PI / 2 - Math.PI / 6;
    scene.add(group);
    slabs.push(group);

    // The screenshot's reflection on the floor: same mesh, mirrored in y = 0 every frame (the slab tilts).
    const mirror = new THREE.Mesh(screen.geometry, mirrorMaterial(shot, 0.4));
    mirror.matrixAutoUpdate = false;
    mirror.frustumCulled = false;
    mirror.renderOrder = -1;
    scene.add(mirror);
    mirrors.push({ mesh: mirror, source: screen });
  });

  // The travelling light rig: two of them, for the nearest bay and the next one (a constant light count, so moving
  // between bays never recompiles a shader).
  const rigs: Rig[] = [0, 1].map(() => {
    const key = new THREE.SpotLight(0xffffff, 0, 9, Math.PI / 4.5, 1, 1.8);
    const glow = new THREE.RectAreaLight(0xffffff, 0, BAY_OPEN, H - 0.6);
    const rim = new THREE.RectAreaLight(0xffffff, 0, 0.12, BAY_OPEN);
    scene.add(key, key.target, glow, rim);
    return { key, glow, rim };
  });
  const placeRig = (rig: Rig, i: number, weight: number) => {
    const s = baySide(i);
    const z = bayZ(i);
    const key = keys[i] as THREE.Color;
    const accent = accents[i] as THREE.Color;
    rig.key.color.copy(key).lerp(accent, 0.25);
    rig.key.intensity = 7 * weight;
    rig.key.position.set(s * (hw + 0.9), H - 0.45, z - 0.9);
    rig.key.target.position.set(s * (hw - 0.6), 0.6, z + 0.2);
    rig.key.target.updateMatrixWorld();
    rig.glow.color.copy(key);
    rig.glow.intensity = 2.5 * weight;
    rig.glow.position.set(s * (hw + 0.3), H / 2 - 0.1, z);
    rig.glow.lookAt(-s * 10, H / 2 - 0.1, z);
    rig.rim.color.copy(accent);
    rig.rim.intensity = 6 * weight;
    rig.rim.position.set(s * (hw - 0.2), H - 0.36, z);
    rig.rim.lookAt(s * (hw - 0.2) - s * 0.5, H - 0.36 - 1, z);
  };

  // Environment per bay: the corridor seen from that bay, lit by its rig, with bright stand-ins only the
  // reflections see (ceiling softboxes in the bay's colours, the world as a big glow) for the anisotropic streaks.
  const extras = new THREE.Group();
  const soft = new THREE.MeshBasicMaterial({ color: new THREE.Color(1, 1, 1), side: THREE.DoubleSide });
  const glowMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(1, 1, 1), side: THREE.DoubleSide });
  for (const x of [-0.8, 0.8]) {
    const sb = new THREE.Mesh(new THREE.PlaneGeometry(0.35, len), soft);
    sb.rotation.x = Math.PI / 2;
    sb.position.set(x, H - 0.05, midZ);
    extras.add(sb);
  }
  const bigGlow = new THREE.Mesh(new THREE.PlaneGeometry(BAY_OPEN, H), glowMat);
  bigGlow.rotation.y = Math.PI / 2;
  extras.add(bigGlow);
  scene.add(extras);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envs = BAYS.map((_, i) => {
    const key = keys[i] as THREE.Color;
    soft.color
      .copy(key)
      .lerp(new THREE.Color(1, 1, 1), 0.45)
      .multiplyScalar(6);
    glowMat.color.copy(key).multiplyScalar(5);
    bigGlow.position.set(baySide(i) * (hw + 0.4), H / 2, bayZ(i));
    placeRig(rigs[0] as Rig, i, 1);
    placeRig(rigs[1] as Rig, i, 0);
    fog.color.setRGB(0, 0, 0);
    const pos = new THREE.Vector3(-baySide(i) * 0.3, CORRIDOR.eye, bayZ(i) + 0.8);
    return pmrem.fromScene(scene, 0.02, 0.05, 60, { size: 256, position: pos });
  });
  pmrem.dispose();
  scene.remove(extras);
  scene.environmentIntensity = 1;

  const reflectY = new THREE.Matrix4().makeScale(1, -1, 1);
  const ledColor = new THREE.Color();
  const tmp = new THREE.Color();
  return {
    scene,
    slabs,
    setLeds(states) {
      ledMats.forEach((m, i) => {
        const st = states[i] ?? "unknown";
        m.color.copy(ledColor.set(LED_STATE_COLOR[st])).multiplyScalar(st === "unknown" ? 1 : 30);
      });
    },
    update(time, eye) {
      // Which bays own the light: by distance along the corridor from the point the camera looks at.
      const order = BAYS.map((_, i) => ({ i, d: Math.abs(eye.z - 1.9 - bayZ(i)) })).sort((a, b) => a.d - b.d);
      const a = order[0] as { i: number; d: number };
      const b = order[1] as { i: number; d: number };
      const gap = CORRIDOR.bayGap;
      const wa = 1 - THREE.MathUtils.smoothstep(a.d, gap * 0.35, gap * 0.9) * 0.6;
      const wb = 1 - THREE.MathUtils.smoothstep(b.d, gap * 0.3, gap * 0.95);
      placeRig(rigs[0] as Rig, a.i, wa);
      placeRig(rigs[1] as Rig, b.i, wb * 0.6);
      // Only the owner's key spot: the neighbour's cone flared the near wall.
      (rigs[1] as Rig).key.intensity = 0;
      const ka = keys[a.i] as THREE.Color;
      const kb = keys[b.i] as THREE.Color;
      // Fog and strips: the owner's colour, blended towards the next bay as the camera travels.
      const t = wb / (wa + wb + 1e-6);
      tmp.copy(ka).lerp(kb, t * 0.8);
      fog.color.copy(tmp).multiplyScalar(0.11);
      (scene.background as THREE.Color).copy(tmp).multiplyScalar(0.02);
      strip.color.copy(tmp).multiplyScalar(2.6);
      for (const g of grazers) {
        g.color.copy(tmp);
        g.intensity = 6;
      }
      scene.environment = (envs[a.i] as THREE.WebGLRenderTarget).texture;
      const toExit = eye.z - exitZ;
      exitMat.color.setRGB(9, 8.6, 8.2).multiplyScalar(THREE.MathUtils.smoothstep(-toExit, -4, -0.8));
      for (const m of shafts) (m.uniforms.uTime as { value: number }).value = time;
      for (const { mesh, source } of mirrors) {
        source.updateWorldMatrix(true, false);
        mesh.matrix.multiplyMatrices(reflectY, source.matrixWorld);
        mesh.matrixWorld.copy(mesh.matrix);
        mesh.matrixWorldNeedsUpdate = true;
      }
    },
    dispose() {
      for (const e of envs) e.dispose();
      for (const d of disposables) d.dispose();
    },
  };
}
