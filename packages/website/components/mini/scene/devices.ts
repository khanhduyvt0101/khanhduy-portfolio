import { float, texture, uniform } from "three/tsl";
import * as THREE from "three/webgpu";
import { cap, roundRect, slab } from "./shapes.ts";

/**
 * The display, the iPhone on its stand and the Watch, procedural. Each screen is a `Screen`: a flat emissive face
 * whose content is swapped with a short boot (dip to black, swap, rise with a soft overshoot).
 */

export interface Screen {
  mesh: THREE.Mesh;
  /** Swap the content with a boot animation (or at once when `instant`). */
  show(content: HTMLCanvasElement | null, instant?: boolean): void;
  /** Advance the animation; returns true while it is still moving. */
  update(dt: number): boolean;
}

/** Mip level bias of the screen textures: a screen seen smaller than its texture samples a mip half a level
 * sharper than the default, so text reads crisp instead of soft (still mipmapped, so no shimmer). */
const SCREEN_LOD_BIAS = -0.5;

function makeScreen(geometry: THREE.BufferGeometry, gain: number, anisotropy: number): Screen {
  // Brightness stays at or below 1 (x gain, plus the short boot flash): far under the bloom threshold, so the bloom
  // never halos and softens the screen.
  const mat = new THREE.MeshBasicNodeMaterial({ color: 0x000000 });
  const level = uniform(new THREE.Color(0x000000));
  const mesh = new THREE.Mesh(geometry, mat);
  let tex: THREE.CanvasTexture | null = null;
  let next: HTMLCanvasElement | null | undefined;
  let power = 0;
  let phase: "idle" | "down" | "up" = "idle";
  let t = 0;
  const apply = (p: number) => {
    mat.color.setScalar(Math.max(0, p) * gain);
    level.value.setScalar(Math.max(0, p) * gain);
  };
  // One texture per screen, re-filled on each swap: replacing the texture (or dropping the map) rebuilt the
  // material on every boot, a 50-150 ms hitch on phones right as the app appeared. An empty screen keeps the last
  // image at zero power (black).
  const swap = (c: HTMLCanvasElement | null) => {
    if (!c) return;
    if (!tex) {
      tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      // Trilinear mipmaps (the default for a canvas texture) plus the GPU's full anisotropy for the tilted panels.
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.anisotropy = anisotropy;
      mat.colorNode = texture(tex).bias(float(SCREEN_LOD_BIAS)).mul(level);
      mat.needsUpdate = true;
      return;
    }
    if (tex.image !== c) {
      const old = tex.image as HTMLCanvasElement;
      // A different size needs new GPU storage; the same size is a plain re-upload.
      if (old.width !== c.width || old.height !== c.height) {
        tex.dispose();
      }
      tex.image = c;
    }
    tex.needsUpdate = true;
  };
  return {
    mesh,
    show(content, instant = false) {
      if (instant) {
        swap(content);
        power = content ? 1 : 0;
        phase = "idle";
        apply(power);
        return;
      }
      next = content;
      phase = "down";
      t = 0;
    },
    update(dt) {
      if (phase === "idle") return false;
      t += dt;
      if (phase === "down") {
        power = Math.max(0, power - dt * 9);
        apply(power);
        if (power <= 0) {
          swap(next ?? null);
          phase = next ? "up" : "idle";
          t = 0;
        }
        return true;
      }
      // Rise: a quick flash past full brightness, then settle (a panel waking up).
      const k = Math.min(1, t / 0.55);
      power = k < 0.25 ? (k / 0.25) * 1.5 : 1 + 0.5 * (1 - (k - 0.25) / 0.75) ** 2;
      apply(power);
      if (k >= 1) {
        phase = "idle";
        apply(1);
      }
      return true;
    },
  };
}

export interface Materials {
  aluminium: THREE.MeshPhysicalMaterial;
  darkGlass: THREE.MeshPhysicalMaterial;
  /** Anisotropic filtering for the screens: the GPU's maximum, at most 16. */
  anisotropy: number;
}

export function deviceMaterials(
  maps: { normal: THREE.Texture; roughness: THREE.Texture },
  maxAnisotropy: number,
): Materials {
  return {
    anisotropy: Math.max(1, Math.min(16, maxAnisotropy)),
    aluminium: new THREE.MeshPhysicalMaterial({
      color: new THREE.Color("#c9ccd1"),
      metalness: 1,
      roughness: 0.3,
      roughnessMap: maps.roughness,
      envMapIntensity: 2.1,
    }),
    darkGlass: new THREE.MeshPhysicalMaterial({
      color: 0x050506,
      metalness: 0,
      roughness: 0.08,
      clearcoat: 1,
      clearcoatRoughness: 0.03,
    }),
  };
}

/** Stands a footprint-in-xz slab up so its footprint faces +z (w across x, h up y, depth along z from 0). */
function standUp(g: THREE.BufferGeometry): THREE.BufferGeometry {
  g.rotateX(Math.PI / 2);
  return g;
}

export const DISPLAY = { w: 0.623, h: 0.358, depth: 0.012, bottom: 0.1, tilt: 0.07, screenW: 0.597, screenH: 0.336 };

export function createDisplay(m: Materials): { group: THREE.Group; screen: Screen } {
  const group = new THREE.Group();
  group.name = "display";
  const { w, h, depth } = DISPLAY;
  const panel = new THREE.Group();
  const body = new THREE.Mesh(standUp(slab(roundRect(w - 0.004, h - 0.004, 0.012), depth, 0.002)), m.aluminium);
  body.castShadow = true;
  const front = new THREE.Mesh(standUp(cap(roundRect(w - 0.003, h - 0.003, 0.012))), m.darkGlass);
  front.position.z = depth + 0.0003;
  const screen = makeScreen(standUp(cap(roundRect(DISPLAY.screenW, DISPLAY.screenH, 0.004))), 0.85, m.anisotropy);
  screen.mesh.position.set(0, 0.004, depth + 0.0006);
  panel.add(body, front, screen.mesh);
  panel.position.set(0, DISPLAY.bottom + h / 2, 0.02);
  panel.rotation.x = -DISPLAY.tilt;
  // Stand: a bent aluminium plate behind the panel and its foot on the desk.
  const arm = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.26, 0.007), m.aluminium);
  arm.position.set(0, 0.13, -0.045);
  arm.rotation.x = -0.32;
  arm.castShadow = true;
  const foot = new THREE.Mesh(slab(roundRect(0.13, 0.17, 0.012), 0.006, 0.0015), m.aluminium);
  foot.position.set(0, 0, -0.04);
  foot.receiveShadow = true;
  foot.castShadow = true;
  group.add(panel, arm, foot);
  return { group, screen: screen };
}

export const IPHONE = { w: 0.0716, h: 0.1467, depth: 0.0083, tilt: 0.3 };

export function createIphone(m: Materials): { group: THREE.Group; screen: Screen } {
  const group = new THREE.Group();
  group.name = "iphone";
  const titanium = new THREE.MeshPhysicalMaterial({
    color: 0x8a8c90,
    metalness: 1,
    roughness: 0.34,
    envMapIntensity: 2.1,
  });
  const phone = new THREE.Group();
  const { w, h, depth } = IPHONE;
  const body = new THREE.Mesh(standUp(slab(roundRect(w - 0.002, h - 0.002, 0.0105), depth, 0.001, 3)), titanium);
  body.castShadow = true;
  const front = new THREE.Mesh(standUp(cap(roundRect(w - 0.0016, h - 0.0016, 0.0105))), m.darkGlass);
  front.position.z = depth + 0.0002;
  const screen = makeScreen(standUp(cap(roundRect(w - 0.0046, h - 0.0046, 0.0092))), 0.72, m.anisotropy);
  screen.mesh.position.z = depth + 0.0004;
  const island = new THREE.Mesh(
    standUp(cap(roundRect(0.0185, 0.0054, 0.0027))),
    new THREE.MeshBasicMaterial({ color: 0x000000 }),
  );
  island.position.set(0, h / 2 - 0.0078, depth + 0.0006);
  phone.add(body, front, screen.mesh, island);
  // Leaning back on a small aluminium stand.
  phone.position.set(0, 0.012 + (h / 2) * Math.cos(IPHONE.tilt), -0.012);
  phone.rotation.x = -IPHONE.tilt;
  const base = new THREE.Mesh(slab(roundRect(0.078, 0.075, 0.01), 0.008, 0.0015), m.aluminium);
  base.position.z = -0.02;
  base.castShadow = true;
  base.receiveShadow = true;
  const back = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.075, 0.005), m.aluminium);
  back.position.set(0, 0.04, -0.045);
  back.rotation.x = -IPHONE.tilt - 0.08;
  back.castShadow = true;
  const lip = new THREE.Mesh(new THREE.BoxGeometry(0.074, 0.008, 0.004), m.aluminium);
  lip.position.set(0, 0.012, 0.0);
  group.add(phone, base, back, lip);
  return { group, screen };
}

export const WATCH = { w: 0.0395, h: 0.046, depth: 0.0107 };

export function createWatch(m: Materials): { group: THREE.Group; screen: Screen } {
  const group = new THREE.Group();
  group.name = "watch";
  const band = new THREE.MeshPhysicalMaterial({ color: 0x1b1d21, roughness: 0.72, sheen: 0.4, sheenRoughness: 0.6 });
  for (const dir of [-1, 1]) {
    const strap = new THREE.Mesh(slab(roundRect(0.024, 0.08, 0.008), 0.0032, 0.0012, 2), band);
    strap.position.set(0, 0, dir * 0.052);
    strap.castShadow = true;
    strap.receiveShadow = true;
    group.add(strap);
  }
  const caseMesh = new THREE.Mesh(
    slab(roundRect(WATCH.w - 0.003, WATCH.h - 0.003, 0.0095), WATCH.depth, 0.0024),
    m.aluminium,
  );
  caseMesh.position.y = 0.002;
  caseMesh.castShadow = true;
  const glass = new THREE.Mesh(cap(roundRect(WATCH.w - 0.003, WATCH.h - 0.003, 0.009)), m.darkGlass);
  glass.position.y = 0.002 + WATCH.depth + 0.0002;
  const screen = makeScreen(cap(roundRect(WATCH.w - 0.0062, WATCH.h - 0.0062, 0.0078)), 0.8, m.anisotropy);
  screen.mesh.position.y = 0.002 + WATCH.depth + 0.0004;
  const crown = new THREE.Mesh(new THREE.CylinderGeometry(0.0034, 0.0034, 0.004, 24), m.aluminium);
  crown.rotation.z = Math.PI / 2;
  crown.position.set(WATCH.w / 2 + 0.0012, 0.002 + WATCH.depth * 0.6, -0.008);
  group.add(caseMesh, glass, screen.mesh, crown);
  return { group, screen };
}
