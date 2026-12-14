import * as THREE from "three";
import { RectAreaLightUniformsLib } from "three/examples/jsm/lights/RectAreaLightUniformsLib.js";
import type { SceneTextures } from "./assets.ts";
import { createMacMini, LED_LOCAL, type MacMini, MINI } from "./mac-mini.ts";
import { createRainGlass } from "./rain-glass.ts";
import { beadBlastMaps, contactShadow, type WindowLayer } from "./textures.ts";

/**
 * The room: a walnut desk, the Mac mini and its one cable, a dark wall with a rainy window onto the city. The city
 * is its own scene (three layered planes = real parallax) rendered before the room into `outsideTarget`, which the
 * rain glass refracts. Saigon is only light here: the window, its reflections on the metal and the wet desk.
 */

export const WINDOW = { x0: -0.95, x1: 0.95, y0: 0.14, y1: 1.24, z: -0.78 } as const;
export const LED_COLOR = new THREE.Color("#4dff7a");

export interface Room {
  scene: THREE.Scene;
  outside: THREE.Scene;
  outsideTarget: THREE.WebGLRenderTarget;
  mini: MacMini;
  ledWorld: THREE.Vector3;
  /** Light levels for this frame: LED power, city/room light, night (0) or dawn (1), clock seconds. */
  update(s: { led: number; ambient: number; dawn: boolean; time: number }): void;
  setSize(w: number, h: number): void;
  dispose(): void;
}

function layerPlane(tex: THREE.Texture, w: number, h: number, y: number, z: number, x = 0, gain = 1) {
  const m = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, toneMapped: false });
  m.color.setScalar(gain);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), m);
  mesh.position.set(x, y, z);
  return mesh;
}

/** Environment for reflections: dark room, the window as a big emissive panel, a faint ceiling bounce. */
function envScene(tex: Record<WindowLayer, THREE.Texture>, dawn: boolean): THREE.Scene {
  const s = new THREE.Scene();
  s.background = new THREE.Color(dawn ? 0x0d0f14 : 0x020203);
  const w = WINDOW.x1 - WINDOW.x0;
  const h = WINDOW.y1 - WINDOW.y0;
  const cy = (WINDOW.y0 + WINDOW.y1) / 2;
  const gain = dawn ? 3 : 2.4;
  for (const [layer, z] of [
    ["far", WINDOW.z - 0.05],
    ["mid", WINDOW.z - 0.03],
    ["near", WINDOW.z - 0.01],
  ] as const) {
    const p = layerPlane(tex[layer], w, h, cy, z);
    (p.material as THREE.MeshBasicMaterial).color.setScalar(gain);
    s.add(p);
  }
  // Ceiling bounce and a dim strip from the door behind the camera: gives the lid a gradient to reflect.
  const bounce = new THREE.Mesh(
    new THREE.PlaneGeometry(2.4, 1.6),
    new THREE.MeshBasicMaterial({
      color: dawn ? new THREE.Color(0.5, 0.55, 0.7) : new THREE.Color(0.16, 0.15, 0.2),
      side: THREE.DoubleSide,
    }),
  );
  bounce.rotation.x = Math.PI / 2;
  bounce.position.set(0, 1.6, 0);
  const door = new THREE.Mesh(
    new THREE.PlaneGeometry(0.5, 1.2),
    new THREE.MeshBasicMaterial({ color: dawn ? 0x2a2a30 : 0x1a120c, side: THREE.DoubleSide }),
  );
  door.position.set(-0.8, 0.7, 2.2);
  // The room behind the camera, faintly lit by the window: keeps the front faces dark grey, not void.
  const backWall = new THREE.Mesh(
    new THREE.PlaneGeometry(4, 2.4),
    new THREE.MeshBasicMaterial({
      color: dawn ? new THREE.Color(0.3, 0.3, 0.36) : new THREE.Color(0.09, 0.07, 0.06),
      side: THREE.DoubleSide,
    }),
  );
  backWall.position.set(0, 0.8, 1.8);
  // A tall soft strip off to the right (a lit doorway): the long specular streak down the corners.
  const strip = new THREE.Mesh(
    new THREE.PlaneGeometry(0.25, 1.6),
    new THREE.MeshBasicMaterial({
      color: dawn ? new THREE.Color(2.4, 2.4, 2.6) : new THREE.Color(1.8, 1.25, 0.85),
      side: THREE.DoubleSide,
    }),
  );
  strip.position.set(1.4, 0.7, 0.9);
  strip.lookAt(0, 0.1, 0);
  // Neon spill from below the window (signs in the alley).
  const neon = new THREE.Mesh(
    new THREE.PlaneGeometry(1.4, 0.08),
    new THREE.MeshBasicMaterial({ color: dawn ? new THREE.Color(0.3, 0.3, 0.35) : new THREE.Color(4, 0.6, 1.4) }),
  );
  neon.position.set(0.2, WINDOW.y0 + 0.05, WINDOW.z - 0.02);
  // Neon bounce on the walls around: coloured streaks for the sides of the machine.
  const bands: [number, number, number, THREE.Color][] = dawn
    ? []
    : [
        [-1.3, 0.35, 0.2, new THREE.Color(2.2, 0.25, 0.9)],
        [1.5, 0.25, -0.3, new THREE.Color(0.2, 1.8, 1.7)],
        [-0.6, 0.2, 1.7, new THREE.Color(1.6, 0.7, 0.2)],
      ];
  for (const [x, y, z, c] of bands) {
    const b = new THREE.Mesh(
      new THREE.PlaneGeometry(0.9, 0.12),
      new THREE.MeshBasicMaterial({ color: c, side: THREE.DoubleSide }),
    );
    b.position.set(x, y, z);
    b.lookAt(0, 0.03, 0);
    s.add(b);
  }
  s.add(bounce, door, neon, backWall, strip);
  return s;
}

export function createRoom(renderer: THREE.WebGLRenderer, tex: SceneTextures): Room {
  RectAreaLightUniformsLib.init();
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);

  // Reflections: one PMREM per time of day, switched at the white-out cut.
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envNight = pmrem.fromScene(envScene(tex.window.night, false), 0.02, 0.05, 50);
  const envDawn = pmrem.fromScene(envScene(tex.window.dawn, true), 0.02, 0.05, 50);
  pmrem.dispose();
  scene.environment = envNight.texture;

  // The Mac mini.
  const mini = createMacMini(beadBlastMaps());
  scene.add(mini.group);
  const ledWorld = LED_LOCAL.clone();

  // Contact shadow: the foot is inset, so the gap under the body reads dark.
  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(MINI.size * 1.55, MINI.size * 1.55),
    new THREE.MeshBasicMaterial({ map: contactShadow(), transparent: true, depthWrite: false, color: 0x000000 }),
  );
  (shadow.material as THREE.MeshBasicMaterial).alphaMap = (shadow.material as THREE.MeshBasicMaterial).map;
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.0004;
  scene.add(shadow);

  // Desk: walnut with a satin clear coat that catches the window and the LED.
  tex.walnut.repeat.set(3, 1.5);
  const desk = new THREE.Mesh(
    new THREE.BoxGeometry(2.6, 0.04, 1.3),
    new THREE.MeshPhysicalMaterial({
      map: tex.walnut,
      color: 0x6a5a52,
      roughness: 0.55,
      clearcoat: 0.6,
      clearcoatRoughness: 0.12,
      envMapIntensity: 0.9,
    }),
  );
  desk.position.set(0, -0.02, -0.13);
  desk.receiveShadow = true;
  scene.add(desk);

  // The one cable: power, out of the back, across the desk and off the edge.
  const cablePath = new THREE.CatmullRomCurve3(
    [
      [0.018, 0.014, -0.0625],
      [0.02, 0.011, -0.085],
      [0.035, 0.0025, -0.13],
      [0.14, 0.0025, -0.26],
      [0.4, 0.0025, -0.38],
      [0.75, 0.0025, -0.5],
      [1.05, -0.02, -0.56],
    ].map(([x, y, z]) => new THREE.Vector3(x, y, z)),
  );
  const cable = new THREE.Mesh(
    new THREE.TubeGeometry(cablePath, 160, 0.0024, 12, false),
    new THREE.MeshPhysicalMaterial({ color: 0x18181a, roughness: 0.42, clearcoat: 0.3, clearcoatRoughness: 0.4 }),
  );
  cable.castShadow = true;
  const plug = new THREE.Mesh(
    new THREE.CylinderGeometry(0.0045, 0.0045, 0.014, 24),
    new THREE.MeshPhysicalMaterial({ color: 0x1c1c1e, roughness: 0.38 }),
  );
  plug.rotation.x = Math.PI / 2;
  plug.position.set(0.018, 0.014, -0.068);
  scene.add(cable, plug);

  // Wall with the window opening, frame and mullion.
  const wallMat = new THREE.MeshStandardMaterial({ color: 0x0e0d0d, roughness: 0.9 });
  const wall = (w: number, h: number, x: number, y: number) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, 0.1), wallMat);
    m.position.set(x, y, WINDOW.z - 0.05);
    scene.add(m);
  };
  wall(6, 2, 0, WINDOW.y0 - 1);
  wall(6, 2, 0, WINDOW.y1 + 1);
  wall(2, 1.2, WINDOW.x0 - 1, 0.7);
  wall(2, 1.2, WINDOW.x1 + 1, 0.7);
  const frameMat = new THREE.MeshPhysicalMaterial({ color: 0x111215, metalness: 0.8, roughness: 0.35 });
  const ww = WINDOW.x1 - WINDOW.x0;
  const wh = WINDOW.y1 - WINDOW.y0;
  const cy = (WINDOW.y0 + WINDOW.y1) / 2;
  for (const [w, h, x, y] of [
    [ww + 0.06, 0.035, 0, WINDOW.y0],
    [ww + 0.06, 0.035, 0, WINDOW.y1],
    [0.035, wh, WINDOW.x0, cy],
    [0.035, wh, WINDOW.x1, cy],
    [0.03, wh, 0.18, cy],
  ] as const) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, 0.05), frameMat);
    m.position.set(x, y, WINDOW.z + 0.01);
    scene.add(m);
  }

  // Outside: three layers at real depths; rendered alone into outsideTarget.
  const outside = new THREE.Scene();
  outside.background = new THREE.Color(0x000000);
  const layersOf = (t: Record<WindowLayer, THREE.Texture>) => [
    layerPlane(t.far, 240, 120, 22, -90, 0, 2.2),
    layerPlane(t.mid, 30, 15, 2.6, -11, 0, 2.6),
    layerPlane(t.near, 7, 3.5, 1.2, -2.6, 0, 2.2),
  ];
  const night = layersOf(tex.window.night);
  const dawnLayers = layersOf(tex.window.dawn);
  outside.add(...night, ...dawnLayers);
  const outsideTarget = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
  });
  const glass = createRainGlass(outsideTarget.texture);
  glass.uniforms.uAspect.value = ww / wh;
  const pane = new THREE.Mesh(new THREE.PlaneGeometry(ww, wh), glass.material);
  pane.position.set(0, cy, WINDOW.z);
  scene.add(pane);

  // Window light: warm sodium on the left half, teal neon on the right. Rect lights give the long soft highlights
  // the bevels need; a weak shadowing moon-light grounds the mini.
  const warm = new THREE.RectAreaLight(0xff9a4a, 1, ww / 2, wh);
  warm.position.set(WINDOW.x0 + ww / 4, cy, WINDOW.z + 0.02);
  warm.lookAt(warm.position.x, cy, 1);
  const teal = new THREE.RectAreaLight(0x3fd6e0, 1, ww / 2, wh);
  teal.position.set(WINDOW.x1 - ww / 4, cy, WINDOW.z + 0.02);
  teal.lookAt(teal.position.x, cy, 1);
  const moon = new THREE.DirectionalLight(0x9fb4ff, 1);
  moon.position.set(0.35, 1.1, -0.9);
  moon.castShadow = true;
  moon.shadow.mapSize.set(2048, 2048);
  moon.shadow.camera.left = moon.shadow.camera.bottom = -0.35;
  moon.shadow.camera.right = moon.shadow.camera.top = 0.35;
  moon.shadow.camera.near = 0.5;
  moon.shadow.camera.far = 3;
  moon.shadow.radius = 6;
  moon.shadow.bias = -0.0004;
  const ledLight = new THREE.PointLight(LED_COLOR, 0, 0.6, 2);
  ledLight.position.copy(LED_LOCAL).add(new THREE.Vector3(0, 0, 0.004));
  // A soft fill from front left (the room's own light): a gradient down the front face.
  const fill = new THREE.RectAreaLight(0xffe0c4, 1, 0.7, 0.45);
  fill.position.set(-0.4, 0.42, 0.6);
  fill.lookAt(0, 0.03, 0);
  scene.add(warm, teal, moon, ledLight, fill);

  return {
    scene,
    outside,
    outsideTarget,
    mini,
    ledWorld,
    update({ led, ambient, dawn, time }) {
      mini.setLed(led, LED_COLOR);
      ledLight.intensity = led * 0.012;
      for (const m of night) m.visible = !dawn;
      for (const m of dawnLayers) m.visible = dawn;
      scene.environment = dawn ? envDawn.texture : envNight.texture;
      scene.environmentIntensity = ambient * (dawn ? 1.3 : 1);
      warm.color.set(dawn ? 0xf2b7c4 : 0xff9a4a);
      teal.color.set(dawn ? 0x9cb8ff : 0x3fd6e0);
      warm.intensity = ambient * (dawn ? 5 : 1.4);
      teal.intensity = ambient * (dawn ? 5 : 2.0);
      moon.intensity = ambient * (dawn ? 1.4 : 0.35);
      fill.intensity = ambient * (dawn ? 2 : 1.2);
      glass.uniforms.uTime.value = time;
      glass.uniforms.uLight.value = ambient * (dawn ? 1.1 : 1);
    },
    setSize(w, h) {
      outsideTarget.setSize(Math.max(1, Math.round(w / 2)), Math.max(1, Math.round(h / 2)));
      glass.uniforms.uResolution.value.set(w, h);
    },
    dispose() {
      envNight.dispose();
      envDawn.dispose();
      outsideTarget.dispose();
    },
  };
}
