import * as THREE from "three";
import { RectAreaLightUniformsLib } from "three/examples/jsm/lights/RectAreaLightUniformsLib.js";
import type { SceneTextures } from "./assets.ts";
import { createMacMini, LED_LOCAL, type MacMini, MINI } from "./mac-mini.ts";
import { createRainGlass } from "./rain-glass.ts";
import { envScene } from "./room-env.ts";
import { beadBlastMaps, deskRoughness, squircleShadow, type WindowLayer } from "./textures.ts";

/**
 * The room: a walnut desk against a rainy window, the Mac mini and its one cable. The city is its own scene (the
 * three W1 layers on planes at real depths = real parallax), rendered before the room into `outsideTarget`, which
 * the rain glass refracts. Saigon is only light here: the window, its reflection in the metal and on the desk.
 *
 * The desk reflection is a real planar mirror: the room is rendered once more flipped about the desk top (same
 * camera, so it lines up per pixel with the frame and its depth of field) into `reflTarget`, and the desk reads it
 * through its own roughness (a blurrier mip where the finish is duller) and Fresnel.
 */

export const WINDOW = { x0: -1.1, x1: 1.1, y0: 0.004, y1: 1.15, z: -0.55 } as const;
export const LED_COLOR = new THREE.Color("#4dff7a");

export interface Room {
  scene: THREE.Scene;
  mini: MacMini;
  ledWorld: THREE.Vector3;
  /**
   * Light levels for this frame: LED power, city/room light, the dawn shot, how far night has crossfaded into dawn
   * (0..1, the W1 -> W2 plates and the lights), clock seconds.
   */
  update(s: { led: number; ambient: number; dawn: boolean; dawnMix: number; time: number }): void;
  /** Renders the room (outside, desk reflection, room) for one camera sample into `target`. */
  render(renderer: THREE.WebGLRenderer, camera: THREE.Camera, target: THREE.WebGLRenderTarget): void;
  setSize(w: number, h: number): void;
  dispose(): void;
}

/** An image layer outside, sized so all three line up as one plate from the hero eye (`k` = width per metre). */
function layerPlane(tex: THREE.Texture, z: number, gain: number, eye: THREE.Vector3, k = 2.3) {
  const d = eye.z - z;
  const w = k * d;
  const m = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, toneMapped: false });
  m.color.setScalar(gain);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, w * (9 / 16)), m);
  mesh.position.set(eye.x, eye.y + d * 0.06, z);
  return mesh;
}

function mipTarget(): THREE.WebGLRenderTarget {
  return new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
  });
}

export function createRoom(renderer: THREE.WebGLRenderer, tex: SceneTextures): Room {
  RectAreaLightUniformsLib.init();
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);

  // Reflections: one PMREM per time of day from the real stills, switched at the white-out cut.
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envOf = (layers: Record<WindowLayer, THREE.Texture>, dawn: boolean) =>
    pmrem.fromScene(
      envScene({ window: layers, walnut: tex.walnut, worlds: tex.worlds, dawn, rect: WINDOW }),
      0,
      0.05,
      50,
    );
  const envNight = envOf(tex.window.night, false);
  const envDawn = envOf(tex.window.dawn, true);
  pmrem.dispose();
  scene.environment = envNight.texture;

  // The Mac mini.
  const mini = createMacMini(beadBlastMaps());
  scene.add(mini.group);
  const ledWorld = LED_LOCAL.clone();

  // Grounding: a tight contact line under the foot gap and a soft AO ring a few centimetres out.
  const shadows: THREE.Mesh[] = [];
  for (const [plane, blur, opacity, size] of [
    [0.2, 0.0025, 0.95, MINI.size * 0.98],
    [0.42, 0.028, 0.75, MINI.size * 1.04],
  ] as const) {
    const t = squircleShadow(size, plane, blur, opacity);
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(plane, plane),
      // The shadow is black with its shape in the alpha channel: `map` (alphaMap would read G = 0).
      new THREE.MeshBasicMaterial({ color: 0x000000, map: t, transparent: true, depthWrite: false }),
    );
    m.rotation.x = -Math.PI / 2;
    m.position.y = 0.0003 + shadows.length * 0.0001;
    m.renderOrder = 1;
    shadows.push(m);
    scene.add(m);
  }

  // Desk: real walnut (D1), oiled finish with patchy roughness, reading the planar reflection.
  const reflTarget = mipTarget();
  const viewRes = new THREE.Vector2(1, 1);
  const deskRough = deskRoughness();
  deskRough.repeat.set(2, 1);
  tex.walnut.repeat.set(2.2, 1.1);
  const deskMat = new THREE.MeshPhysicalMaterial({
    map: tex.walnut,
    color: 0xa08a7c,
    roughness: 1,
    roughnessMap: deskRough,
    envMapIntensity: 0.6,
  });
  const reflUniforms = { tRefl: { value: reflTarget.texture }, uViewRes: { value: viewRes }, uRefl: { value: 1.4 } };
  deskMat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, reflUniforms);
    shader.fragmentShader = shader.fragmentShader
      .replace("void main() {", "uniform sampler2D tRefl;\nuniform vec2 uViewRes;\nuniform float uRefl;\nvoid main() {")
      .replace(
        "#include <opaque_fragment>",
        `{
  vec2 ruv = gl_FragCoord.xy / uViewRes;
  float rough = clamp(roughnessFactor, 0.0, 1.0);
  vec3 refl = textureLod(tRefl, ruv, mix(1.2, 5.5, rough)).rgb;
  float cosv = clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0);
  float fres = 0.04 + 0.96 * pow(1.0 - cosv, 5.0);
  outgoingLight = outgoingLight * (1.0 - fres) + refl * fres * uRefl * mix(1.0, 0.45, rough);
}
#include <opaque_fragment>`,
      );
  };
  deskMat.customProgramCacheKey = () => "den-desk-refl";
  const desk = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.04, 1.2), deskMat);
  desk.position.set(0, -0.02, WINDOW.z + 0.6);
  desk.receiveShadow = true;
  scene.add(desk);

  // The one cable: power, out of the back, across the desk and off the edge.
  const cablePath = new THREE.CatmullRomCurve3(
    [
      [0.018, 0.014, -0.0625],
      [0.02, 0.011, -0.085],
      [0.035, 0.0025, -0.13],
      [0.14, 0.0025, -0.24],
      [0.4, 0.0025, -0.33],
      [0.75, 0.0025, -0.42],
      [1.32, -0.02, -0.47],
    ].map(([x, y, z]) => new THREE.Vector3(x, y, z)),
  );
  const cable = new THREE.Mesh(
    new THREE.TubeGeometry(cablePath, 160, 0.0024, 12, false),
    new THREE.MeshPhysicalMaterial({ color: 0x1a1a1c, roughness: 0.42, clearcoat: 0.3, clearcoatRoughness: 0.4 }),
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
  wall(8, 2, 0, WINDOW.y0 - 1);
  wall(8, 2, 0, WINDOW.y1 + 1);
  wall(3, 1.2, WINDOW.x0 - 1.5, 0.6);
  wall(3, 1.2, WINDOW.x1 + 1.5, 0.6);
  const frameMat = new THREE.MeshPhysicalMaterial({ color: 0x111215, metalness: 0.8, roughness: 0.35 });
  const ww = WINDOW.x1 - WINDOW.x0;
  const wh = WINDOW.y1 - WINDOW.y0;
  const cy = (WINDOW.y0 + WINDOW.y1) / 2;
  for (const [w, h, x, y] of [
    [ww + 0.06, 0.008, 0, WINDOW.y0],
    [ww + 0.06, 0.035, 0, WINDOW.y1],
    [0.035, wh, WINDOW.x0, cy],
    [0.035, wh, WINDOW.x1, cy],
    [0.03, wh, -0.42, cy],
  ] as const) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, 0.05), frameMat);
    m.position.set(x, y, WINDOW.z + 0.01);
    scene.add(m);
  }

  // Outside: the three layers at real depths (wires 2.6 m, shophouses 11 m, skyline 90 m out), lined up from the
  // hero eye; rendered alone into outsideTarget. Night and dawn sets crossfade at the exit.
  const outside = new THREE.Scene();
  outside.background = new THREE.Color(0x000000);
  const eye = new THREE.Vector3(0.3, 0.2, 0.35);
  const layersOf = (t: Record<WindowLayer, THREE.Texture>) => [
    layerPlane(t.far, -90, 1, eye),
    layerPlane(t.mid, -11, 1, eye),
    layerPlane(t.near, -2.6, 1, eye),
  ];
  const night = layersOf(tex.window.night);
  const dawnLayers = layersOf(tex.window.dawn);
  night.forEach((m, i) => (m.renderOrder = i));
  dawnLayers.forEach((m, i) => (m.renderOrder = 3 + i));
  // Above the plates: the sky colour of the far plate's top edge, so a camera looking up never sees a void.
  const skyNight = new THREE.Color(0x02080a);
  const skyDawn = new THREE.Color(0x2a3550);
  const sky = new THREE.Color();
  outside.background = sky;
  outside.add(...night, ...dawnLayers);
  const outsideTarget = mipTarget();
  const glass = createRainGlass(outsideTarget.texture);
  glass.uniforms.uAspect.value = ww / wh;
  glass.uniforms.uSize.value = wh;
  const pane = new THREE.Mesh(new THREE.PlaneGeometry(ww, wh), glass.material);
  pane.position.set(0, cy, WINDOW.z);
  scene.add(pane);

  // Window light: warm sodium on the left half, teal neon on the right (rect lights: long soft highlights for the
  // bevels and the desk), a shadowing moon-light that grounds the mini, the LED and a dim room fill.
  const warm = new THREE.RectAreaLight(0xff9a4a, 1, ww / 2, wh);
  warm.position.set(WINDOW.x0 + ww / 4, cy, WINDOW.z + 0.02);
  warm.lookAt(warm.position.x, cy, 1);
  const teal = new THREE.RectAreaLight(0x3fd6e0, 1, ww / 2, wh);
  teal.position.set(WINDOW.x1 - ww / 4, cy, WINDOW.z + 0.02);
  teal.lookAt(teal.position.x, cy, 1);
  const moon = new THREE.DirectionalLight(0x9fb4ff, 1);
  moon.position.set(0.3, 1.1, -0.7);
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
  const fill = new THREE.RectAreaLight(0xdfe6ff, 1, 0.7, 0.45);
  fill.position.set(-0.4, 0.42, 0.6);
  fill.lookAt(0, 0.03, 0);
  // A dim warm lamp somewhere up left: shows the walnut grain round the machine and a soft key on the lid.
  const lamp = new THREE.SpotLight(0xffe2c8, 1, 0, 0.45, 1, 2);
  lamp.position.set(-0.7, 1.3, 0.7);
  lamp.target.position.set(0.05, 0, 0);
  scene.add(warm, teal, moon, ledLight, fill, lamp, lamp.target);

  const glassRes = glass.uniforms.uResolution.value;
  const mirrorHidden: THREE.Object3D[] = [desk, ...shadows];
  function pass(r: THREE.WebGLRenderer, camera: THREE.Camera, target: THREE.WebGLRenderTarget) {
    glassRes.set(target.width, target.height);
    r.setRenderTarget(outsideTarget);
    r.clear();
    r.render(outside, camera);
    r.setRenderTarget(target);
    r.clear();
    r.render(scene, camera);
  }

  return {
    scene,
    mini,
    ledWorld,
    update({ led, ambient, dawn, dawnMix, time }) {
      mini.setLed(led, LED_COLOR);
      ledLight.intensity = led * 0.004;
      // Night -> dawn: the W2 plates fade in over W1, the lights follow, the reflections switch halfway.
      const k = dawn ? dawnMix : 0;
      const lerp = (a: number, b: number) => a + (b - a) * k;
      for (const m of night) {
        m.visible = k < 1;
        (m.material as THREE.MeshBasicMaterial).opacity = 1;
      }
      for (const m of dawnLayers) {
        m.visible = k > 0;
        (m.material as THREE.MeshBasicMaterial).opacity = k;
      }
      const outGain = lerp(3, 2.4) * Math.max(0.05, ambient);
      for (const m of [...night, ...dawnLayers]) (m.material as THREE.MeshBasicMaterial).color.setScalar(outGain);
      sky.copy(skyNight).lerp(skyDawn, k).multiplyScalar(outGain);
      scene.environment = k > 0.5 ? envDawn.texture : envNight.texture;
      scene.environmentIntensity = ambient * lerp(1, 1.2);
      warm.color.set(0xff9a4a).lerp(new THREE.Color(0xf2b7c4), k);
      teal.color.set(0x3fd6e0).lerp(new THREE.Color(0x9cb8ff), k);
      warm.intensity = ambient * lerp(0.25, 1.2);
      teal.intensity = ambient * lerp(0.35, 1.2);
      moon.intensity = ambient * lerp(0.3, 1.4);
      fill.intensity = ambient * lerp(0.6, 1.6);
      lamp.intensity = ambient * lerp(1.6, 0.6);
      glass.uniforms.uTime.value = time;
      glass.uniforms.uLight.value = 1;
    },
    render(r, camera, target) {
      // 1. The mirror: the whole room flipped about the desk top, desk and shadows hidden, shadow maps untouched.
      const shadowUpdate = r.shadowMap.needsUpdate;
      r.shadowMap.needsUpdate = false;
      scene.scale.y = -1;
      outside.scale.y = -1;
      for (const o of mirrorHidden) o.visible = false;
      pass(r, camera, reflTarget);
      scene.scale.y = 1;
      outside.scale.y = 1;
      for (const o of mirrorHidden) o.visible = true;
      r.shadowMap.needsUpdate = shadowUpdate;
      // 2. The frame.
      viewRes.set(target.width, target.height);
      pass(r, camera, target);
    },
    setSize(w, h) {
      outsideTarget.setSize(Math.max(1, Math.round(w / 2)), Math.max(1, Math.round(h / 2)));
      reflTarget.setSize(Math.max(1, Math.round(w / 2)), Math.max(1, Math.round(h / 2)));
    },
    dispose() {
      envNight.dispose();
      envDawn.dispose();
      outsideTarget.dispose();
      reflTarget.dispose();
      deskRough.dispose();
    },
  };
}
