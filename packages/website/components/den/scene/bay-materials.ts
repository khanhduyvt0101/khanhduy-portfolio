import * as THREE from "three";

/**
 * Shader materials of the bays. The screenshot and the icon write alpha = SCREEN_ALPHA into the HDR target: the
 * final pass (stage.ts) shows those pixels as they are (sRGB, full contrast) instead of through AgX, which would
 * flatten them. They are the only sharp imagery in the corridor.
 */
export const SCREEN_ALPHA = 4;

const vert = /* glsl */ `
varying vec2 vUv;
varying float vDepth;
varying float vFacing;
void main() {
  vUv = uv;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vDepth = -mv.z;
  vFacing = abs(dot(normalize(normalMatrix * normal), normalize(-mv.xyz)));
  gl_Position = projectionMatrix * mv;
}`;

/** The app screenshot (or icon, `uRadius` > 0 rounds the corners), unlit, flagged to skip the tone mapper. */
export function screenMaterial(map: THREE.Texture, radius = 0, aspect = 1): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { map: { value: map }, uGain: { value: 1 }, uRadius: { value: radius }, uAspect: { value: aspect } },
    vertexShader: vert,
    fragmentShader: /* glsl */ `
uniform sampler2D map; uniform float uGain; uniform float uRadius; uniform float uAspect;
varying vec2 vUv;
void main() {
  if (uRadius > 0.0) {
    vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
    vec2 b = vec2(uAspect, 1.0) * 0.5 - uRadius;
    if (length(max(abs(p) - b, 0.0)) > uRadius) discard;
  }
  vec4 c = texture2D(map, vUv);
  gl_FragColor = vec4(c.rgb * uGain, ${SCREEN_ALPHA.toFixed(1)});
}`,
    fog: false,
  });
}

/** The screenshot's soft reflection on the floor: a mirrored, blurred copy, masked to the floor by the stencil. */
export function mirrorMaterial(map: THREE.Texture, strength: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { map: { value: map }, uStrength: { value: strength } },
    vertexShader: vert,
    fragmentShader: /* glsl */ `
uniform sampler2D map; uniform float uStrength;
varying vec2 vUv;
void main() {
  vec3 c = texture2D(map, vUv, 3.5).rgb;
  // Strongest at the slab's lower edge (nearest the floor), gone by its middle.
  float f = pow(clamp(1.0 - vUv.y, 0.0, 1.0), 2.2) * smoothstep(0.0, 0.08, vUv.x) * smoothstep(1.0, 0.92, vUv.x);
  gl_FragColor = vec4(c * uStrength * f, 0.0);
}`,
    fog: false,
    depthTest: false,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
    stencilWrite: true,
    stencilRef: 1,
    stencilFunc: THREE.EqualStencilFunc,
    stencilFail: THREE.KeepStencilOp,
    stencilZFail: THREE.KeepStencilOp,
    stencilZPass: THREE.KeepStencilOp,
  });
}

/** The bay's world (E1-E7) behind the slab: heavily blurred, graded to the key colour, feathered into the dark. */
export function worldMaterial(map: THREE.Texture, key: THREE.Color, gain: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { map: { value: map }, uKey: { value: key }, uGain: { value: gain } },
    vertexShader: vert,
    fragmentShader: /* glsl */ `
uniform sampler2D map; uniform vec3 uKey; uniform float uGain;
varying vec2 vUv;
void main() {
  vec3 c = texture2D(map, vUv * vec2(0.7, 0.8) + vec2(0.15, 0.1), 6.0).rgb;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(c, uKey * l * 2.4, 0.45);
  // A soft light source deep in the haze, not a picture: falls to black long before the recess edges.
  vec2 q = (vUv - vec2(0.5, 0.6)) * vec2(1.3, 1.5);
  float glow = exp(-dot(q, q) * 5.0);
  gl_FragColor = vec4(c * uGain * (0.04 + 2.2 * glow), 1.0);
}`,
    fog: false,
  });
}

/**
 * A light shaft: an additive sheet from the bay's top edge to the corridor floor, brightest at the top, soft at the
 * sides, broken into slats, and faded out near the lens so the camera never flies through a bright quad.
 */
export function shaftMaterial(color: THREE.Color, intensity: number, seed: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: color },
      uIntensity: { value: intensity },
      uSeed: { value: seed },
      uTime: { value: 0 },
    },
    vertexShader: vert,
    fragmentShader: /* glsl */ `
uniform vec3 uColor; uniform float uIntensity; uniform float uSeed; uniform float uTime;
varying vec2 vUv; varying float vDepth; varying float vFacing;
float n1(float x) { return fract(sin(x * 91.7 + uSeed) * 43758.5); }
void main() {
  float u = vUv.x;
  float slat = 0.55 + 0.45 * smoothstep(0.2, 0.8, n1(floor(u * 14.0)));
  float side = pow(max(sin(3.14159 * u), 0.0), 1.6);
  float fall = pow(clamp(vUv.y, 0.0, 1.0), 1.4);
  float near = smoothstep(1.6, 4.5, vDepth);
  // Seen edge-on a sheet would read as a bright streak: it fades out instead.
  near *= smoothstep(0.12, 0.55, vFacing);
  float dust = 0.85 + 0.15 * sin(vUv.y * 40.0 + uTime * 0.6 + u * 9.0);
  gl_FragColor = vec4(uColor * uIntensity * slat * side * fall * near * dust, 0.0);
}`,
    fog: false,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
  });
}
