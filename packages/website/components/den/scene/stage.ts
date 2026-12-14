import * as THREE from "three";
import { FullScreenQuad } from "three/examples/jsm/postprocessing/Pass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { loadSceneTextures } from "./assets.ts";
import { type CameraPose, corridorPath, dawnPath, roomPath } from "./camera-path.ts";
import { SCREEN_ALPHA } from "./bay-materials.ts";
import { createCorridor, type LedState } from "./corridor.ts";
import { createRoom } from "./room.ts";
import { journey, smooth } from "./timeline.ts";

/**
 * The stage: one renderer, the room and the corridor, the camera paths and the post chain. The live page and the
 * film call the same `frame()`:
 *   live   = 1 sample, MSAA, every animation frame;
 *   render = `spp` jittered samples accumulated (sub-pixel AA + thin-lens depth of field), the fallback the spec
 *            names for the path tracer, so a film frame is a pure function of (progress, time).
 * Post: HDR -> selective bloom (only HDR emitters pass the threshold: the LEDs, the strips) -> AgX -> grade, grain,
 * vignette, white-out at the cuts.
 */

export interface StageOptions {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  dpr: number;
  mode: "live" | "render";
  portrait: boolean;
  leds: LedState[];
}

export interface FrameInput {
  /** Page progress 0..1 (see timeline.ts). */
  p: number;
  /** Scene clock, seconds (rain, grain). */
  time: number;
  /** Samples to accumulate (render mode). */
  spp?: number;
  /** Override depth of field (aperture radius per metre of focus distance). */
  aperture?: number;
}

export interface Stage {
  renderer: THREE.WebGLRenderer;
  /** The bay slabs (bay order) and the camera, for the pointer tilt and click (`interact.ts`). */
  slabs: THREE.Group[];
  camera: THREE.PerspectiveCamera;
  frame(input: FrameInput): void;
  setSize(width: number, height: number, dpr: number): void;
  setLeds(leds: LedState[]): void;
  dispose(): void;
}

const finalShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    toneMappingExposure: { value: 1 },
    uExposure: { value: 1 },
    uWhite: { value: 0 },
    uScreen: { value: 0 },
    uWarm: { value: 0 },
    uWhiteColor: { value: new THREE.Color(1, 1, 1) },
    uBlack: { value: 0 },
    uSeed: { value: 0 },
    uGrain: { value: 0.035 },
    uVignette: { value: 0.32 },
    uResolution: { value: new THREE.Vector2(1, 1) },
  },
  vertexShader: /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
  fragmentShader: /* glsl */ `
#define SCREEN_A ${SCREEN_ALPHA.toFixed(1)}
#include <tonemapping_pars_fragment>
uniform sampler2D tDiffuse;
uniform float uExposure;
uniform float uWhite;
uniform float uScreen;
uniform float uWarm;
uniform vec3 uWhiteColor;
uniform float uBlack;
uniform float uSeed;
uniform float uGrain;
uniform float uVignette;
uniform vec2 uResolution;
varying vec2 vUv;
float hash(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
void main() {
  vec4 src = texture2D(tDiffuse, vUv);
  vec3 hdr = src.rgb;
  // Screenshots and icons are flagged in alpha (SCREEN_ALPHA): shown as they are, not through the tone mapper.
  float screen = uScreen * smoothstep(1.6, SCREEN_A - 0.4, src.a);
  vec3 col = AgXToneMapping(hdr * uExposure);
  // AgX "punchy" look: AgX alone is flat and greys the screenshots; restore contrast and saturation.
  col = pow(max(col, 0.0), vec3(1.15));
  float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = max(vec3(0.0), l + (col - l) * 1.1);
  col = mix(col, clamp(hdr, 0.0, 1.0), screen);
  // Dawn: a peach grade, shadows lifted a little.
  col = mix(col, col * vec3(1.07, 1.0, 0.9) + vec3(0.012, 0.008, 0.004), uWarm);
  l = dot(col, vec3(0.2126, 0.7152, 0.0722));
  // Grade: lift the shadows towards teal, keep highlights warm.
  col += vec3(-0.0003, 0.0004, 0.001) * (1.0 - smoothstep(0.0, 0.2, l));
  vec2 q = vUv - 0.5;
  q.x *= uResolution.x / uResolution.y;
  col *= 1.0 - uVignette * smoothstep(0.35, 1.05, length(q));
  col = mix(col, uWhiteColor, uWhite);
  col *= 1.0 - uBlack;
  vec4 outc = sRGBTransferOETF(vec4(max(col, 0.0), 1.0));
  // One grain for film and live, strongest in the mid-tones.
  float g = hash(vec3(gl_FragCoord.xy, uSeed)) - 0.5;
  outc.rgb += g * uGrain * (0.4 + 0.6 * (1.0 - abs(outc.g * 2.0 - 1.0)));
  gl_FragColor = outc;
}`,
};

const accumShader = {
  uniforms: { tDiffuse: { value: null as THREE.Texture | null }, uWeight: { value: 1 } },
  vertexShader: finalShader.vertexShader,
  fragmentShader: /* glsl */ `
uniform sampler2D tDiffuse; uniform float uWeight; varying vec2 vUv;
void main() { gl_FragColor = texture2D(tDiffuse, vUv) * uWeight; }`,
};

/** Low-discrepancy sequence for sample jitter (Halton). */
function halton(i: number, b: number): number {
  let f = 1;
  let r = 0;
  let n = i;
  while (n > 0) {
    f /= b;
    r += f * (n % b);
    n = Math.floor(n / b);
  }
  return r;
}

export async function createStage(opts: StageOptions): Promise<Stage> {
  const live = opts.mode === "live";
  const renderer = new THREE.WebGLRenderer({
    canvas: opts.canvas,
    antialias: false,
    alpha: false,
    powerPreference: "high-performance",
    preserveDrawingBuffer: !live,
  });
  renderer.toneMapping = THREE.NoToneMapping;
  // Every pass clears its own target. With autoClear on, each accumulation quad wiped the sum, so a frame kept
  // only its last sample (scaled by 1/spp): no anti-aliasing, no depth of field, and brightness that fell with spp.
  renderer.autoClear = false;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;

  const tex = await loadSceneTextures();
  const room = createRoom(renderer, tex);
  const corridor = createCorridor(renderer, tex);
  corridor.setLeds(opts.leds);

  const paths = {
    room: roomPath(room.ledWorld.toArray() as [number, number, number], opts.portrait),
    corridor: corridorPath(opts.portrait),
    dawn: dawnPath(opts.portrait),
  };
  const camera = new THREE.PerspectiveCamera(30, opts.width / opts.height, 0.0004, 300);

  const hdrOpts = { type: THREE.HalfFloatType, depthBuffer: true, stencilBuffer: true } as const;
  const hdr = new THREE.WebGLRenderTarget(1, 1, { ...hdrOpts, samples: live ? 4 : 0 });
  const accum = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.5, 0.55, 3.2);
  const accumMat = new THREE.ShaderMaterial({
    ...accumShader,
    uniforms: THREE.UniformsUtils.clone(accumShader.uniforms),
    // Plain sum (AdditiveBlending would scale by the source alpha, which now carries the screenshot flag).
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneFactor,
    depthTest: false,
    depthWrite: false,
    transparent: true,
  });
  const finalMat = new THREE.ShaderMaterial({
    ...finalShader,
    uniforms: THREE.UniformsUtils.clone(finalShader.uniforms),
  });
  const accumQuad = new FullScreenQuad(accumMat);
  const finalQuad = new FullScreenQuad(finalMat);
  const u = finalMat.uniforms as typeof finalShader.uniforms;
  const ua = accumMat.uniforms as typeof accumShader.uniforms;

  let W = 1;
  let H = 1;
  const setSize = (width: number, height: number, dpr: number) => {
    renderer.setPixelRatio(dpr);
    renderer.setSize(width, height, false);
    W = Math.round(width * dpr);
    H = Math.round(height * dpr);
    hdr.setSize(W, H);
    accum.setSize(W, H);
    bloom.setSize(W, H);
    room.setSize(W, H);
    camera.aspect = width / height;
    u.uResolution.value.set(W, H);
  };
  setSize(opts.width, opts.height, opts.dpr);

  const pose: CameraPose = { pos: new THREE.Vector3(), target: new THREE.Vector3(), fov: 30 };
  const fwd = new THREE.Vector3();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  const focusPoint = new THREE.Vector3();
  const miniFront = new THREE.Vector3(0.02, 0.025, 0.055);
  let focusDistance = 1;

  /** Points the camera for sample `i` of `n`: sub-pixel jitter and a point on the lens. */
  function aim(i: number, n: number, aperturePerMetre: number) {
    camera.fov = pose.fov;
    camera.position.copy(pose.pos);
    camera.lookAt(pose.target);
    camera.updateMatrixWorld();
    if (n <= 1) {
      camera.clearViewOffset();
      camera.updateProjectionMatrix();
      return;
    }
    const focus = focusDistance;
    fwd.subVectors(pose.target, pose.pos).normalize();
    right.setFromMatrixColumn(camera.matrixWorld, 0);
    up.setFromMatrixColumn(camera.matrixWorld, 1);
    focusPoint.copy(pose.pos).addScaledVector(fwd, focus);
    const r = Math.sqrt(halton(i + 1, 5)) * aperturePerMetre * focus;
    const a = halton(i + 1, 7) * Math.PI * 2;
    camera.position.addScaledVector(right, Math.cos(a) * r).addScaledVector(up, Math.sin(a) * r);
    camera.lookAt(focusPoint);
    camera.setViewOffset(W, H, halton(i + 1, 2) - 0.5, halton(i + 1, 3) - 0.5, W, H);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  }

  function renderWorld(shot: "room" | "corridor" | "dawn", target: THREE.WebGLRenderTarget) {
    if (shot === "corridor") {
      renderer.setRenderTarget(target);
      renderer.clear();
      renderer.render(corridor.scene, camera);
      return;
    }
    room.render(renderer, camera, target);
  }

  return {
    renderer,
    slabs: corridor.slabs,
    camera,
    setSize,
    setLeds: (leds) => corridor.setLeds(leds),
    frame({ p, time, spp = 1, aperture }) {
      const j = journey(p);
      const dawn = j.shot === "dawn";
      room.update({ led: j.led, ambient: j.ambient, dawn, dawnMix: smooth(0.02, 0.6, j.local), time });
      paths[j.shot].at(j.local, pose);
      corridor.update(time, pose.pos);
      // Focus: the machine in the room (never past it), the look-at point elsewhere.
      focusDistance = pose.pos.distanceTo(pose.target);
      if (j.shot === "room") focusDistance = Math.min(focusDistance, pose.pos.distanceTo(miniFront));
      // Dawn: focus on the window, then rack to the machine as the camera settles on it.
      if (dawn) {
        const k = smooth(0.55, 0.95, j.local);
        focusDistance += (pose.pos.distanceTo(miniFront) - focusDistance) * k;
      }
      // Near plane follows the subject: millimetres at the LED, centimetres elsewhere.
      camera.near = j.shot === "corridor" ? 0.02 : Math.max(0.0002, pose.pos.distanceTo(pose.target) * 0.02);
      camera.near = Math.min(camera.near, 0.005);
      renderer.shadowMap.needsUpdate = true;
      const lens = aperture ?? (j.shot === "corridor" ? 0.006 : j.shot === "dawn" ? 0.004 : 0.0065);
      const n = Math.max(1, Math.floor(spp));
      if (n === 1) {
        aim(0, 1, 0);
        renderWorld(j.shot, hdr);
        bloom.render(renderer, null as unknown as THREE.WebGLRenderTarget, hdr, 0, false);
        u.tDiffuse.value = hdr.texture;
      } else {
        renderer.setRenderTarget(accum);
        // Alpha accumulates too (the screenshot flag), so the sum starts at 0.
        renderer.setClearColor(0x000000, 0);
        renderer.clear();
        renderer.setClearColor(0x000000, 1);
        ua.uWeight.value = 1 / n;
        for (let i = 0; i < n; i++) {
          aim(i, n, lens);
          renderWorld(j.shot, hdr);
          renderer.shadowMap.needsUpdate = false;
          ua.tDiffuse.value = hdr.texture;
          renderer.setRenderTarget(accum);
          accumQuad.render(renderer);
        }
        camera.clearViewOffset();
        bloom.render(renderer, null as unknown as THREE.WebGLRenderTarget, accum, 0, false);
        u.tDiffuse.value = accum.texture;
      }
      u.uWhite.value = j.white;
      u.uScreen.value = j.shot === "corridor" ? 1 : 0;
      u.uWarm.value = dawn ? smooth(0.1, 0.7, j.local) : 0;
      u.uWhiteColor.value.set(j.shot === "corridor" && j.local > 0.5 ? 0xfff6ec : dawn ? 0xfff6ec : 0xe9ffef);
      u.uBlack.value = j.black;
      u.uSeed.value = Math.floor(time * 30) % 997;
      u.uExposure.value = j.shot === "corridor" ? 0.3 : dawn ? 0.5 : 0.52;
      renderer.setRenderTarget(null);
      finalQuad.render(renderer);
    },
    dispose() {
      room.dispose();
      corridor.dispose();
      hdr.dispose();
      accum.dispose();
      bloom.dispose();
      accumQuad.dispose();
      finalQuad.dispose();
      renderer.dispose();
    },
  };
}
