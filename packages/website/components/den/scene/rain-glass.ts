import * as THREE from "three";

/**
 * Rain on glass. The outside layers are rendered first (same camera) into `tOutside`; the glass samples that image
 * at its own screen position through a disc kernel (out-of-focus city = round bokeh, highlights weighted so the
 * lit windows bloom into discs), and every droplet is a tiny lens: it shows the city sharper, flipped and shrunk,
 * a touch brighter than the fog around it, with a thin dark meniscus and a specular glint. Sliding drops leave a
 * clearer streak. Drops are 1-4 mm, so they read as texture on the glass, not as blobs. Time comes from the scene
 * clock, so the film is deterministic.
 */

const vertex = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const fragment = /* glsl */ `
uniform sampler2D tOutside;
uniform vec2 uResolution;
uniform float uTime;
uniform float uAspect;
uniform float uLight;
uniform float uBokeh;
uniform float uSize;
uniform vec3 uGlint;
varying vec2 vUv;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// One droplet per cell (some cells empty). Returns (lens normal xy, coverage).
vec3 beads(vec2 uv, float cells, float seed, float density, float rMin, float rMax, float t) {
  vec2 g = uv * vec2(cells * uAspect, cells);
  vec2 id = floor(g);
  vec2 f = fract(g) - 0.5;
  if (hash12(id + seed) > density) return vec3(0.0);
  vec2 off = (vec2(hash12(id + seed + 7.1), hash12(id + seed + 3.7)) - 0.5) * 0.55;
  float r = mix(rMin, rMax, pow(hash12(id + seed + 1.3), 2.5));
  // Beads grow, then merge away: a slow life cycle per drop.
  float life = fract(t * mix(0.02, 0.06, hash12(id + seed + 9.2)) + hash12(id + seed + 4.4));
  r *= smoothstep(0.0, 0.15, life) * smoothstep(1.0, 0.85, life);
  vec2 d = f - off;
  d.y *= 1.12; // gravity flattens the top a little
  float l = length(d) / max(r, 1e-4);
  if (l >= 1.0) return vec3(0.0);
  return vec3(d / max(r, 1e-4), smoothstep(1.0, 0.82, l));
}

// Sliding drops, one per column: (lens normal xy, coverage) and the clear streak above it.
vec4 sliders(vec2 uv, float t) {
  vec2 g = uv * vec2(7.0 * uAspect, 1.0);
  float col = floor(g.x);
  float h = hash12(vec2(col, 11.0));
  if (h > 0.55) return vec4(0.0);
  float speed = mix(0.05, 0.16, hash12(vec2(col, 5.0)));
  float y = fract(g.y + t * speed + h * 9.0);
  float x = fract(g.x) - 0.5 + sin(g.y * 23.0 + h * 40.0) * 0.012 + (h - 0.3) * 0.5;
  float dropY = 0.08;
  float rx = 0.022;
  // x is in column units (1/7 m), y in metres: the drop is ~3 mm wide, a little taller than wide.
  vec2 d = vec2(x / rx, (y - dropY) / (rx / 7.0 * 1.3));
  float l = length(d);
  vec3 drop = l < 1.0 ? vec3(d, smoothstep(1.0, 0.8, l)) : vec3(0.0);
  float streak = smoothstep(rx * 0.6, 0.0, abs(x)) * smoothstep(dropY, dropY + 0.006, y) * smoothstep(0.4, dropY, y);
  return vec4(drop, streak);
}

vec3 disc(vec2 uv, float radius) {
  // Golden-angle disc, highlights weighted up so the lit windows read as bokeh discs.
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  for (int i = 0; i < 28; i++) {
    float fi = float(i) + 0.5;
    float r = sqrt(fi / 28.0) * radius;
    float a = fi * 2.39996;
    vec2 o = vec2(cos(a), sin(a)) * r;
    o.x *= uResolution.y / uResolution.x;
    vec3 c = textureLod(tOutside, uv + o, 1.0).rgb;
    float w = 1.0 + dot(c, vec3(0.3, 0.6, 0.1)) * 2.0;
    acc += c * w;
    wsum += w;
  }
  return acc / wsum;
}

void main() {
  vec2 screen = gl_FragCoord.xy / uResolution;
  vec2 uv = vUv * uSize;
  vec3 a = beads(uv, 95.0, 0.0, 0.55, 0.10, 0.34, uTime);
  vec3 b = beads(uv * 1.0 + 0.37, 46.0, 17.0, 0.22, 0.10, 0.30, uTime * 0.8);
  vec4 s = sliders(uv, uTime);
  vec3 drop = a;
  if (b.z > drop.z) drop = b;
  if (s.z > drop.z) drop = s.xyz;
  float streak = s.w;

  // Fogged glass: wide bokeh; the streaks behind sliding drops are clearer.
  float radius = uBokeh * mix(1.0, 0.55, streak);
  vec3 col = disc(screen, radius);
  // Condensation scatters a little light: cool, faint lift.
  col = col * mix(0.82, 1.0, streak) + vec3(0.004, 0.006, 0.009) * (1.0 - streak);

  if (drop.z > 0.0) {
    vec2 n = drop.xy;
    float l = length(n);
    // A droplet is a tiny fisheye: it shows a shrunk, flipped, sharper city from a wider cone.
    vec2 refr = screen - n * 0.035;
    vec3 lens = disc(refr, uBokeh * 0.35) * 1.12;
    // Thin dark meniscus at the very edge (total internal reflection), kept subtle.
    lens *= mix(1.0, 0.72, smoothstep(0.78, 1.0, l));
    // Specular glint from the room light, upper left of each drop.
    float glint = smoothstep(0.3, 0.0, length(n - vec2(-0.38, 0.42)));
    lens += uGlint * glint;
    // The lit rim on the lower edge: the drop focuses city light into a thin crescent.
    lens += lens * 1.5 * smoothstep(0.55, 0.9, l) * smoothstep(0.0, 0.6, n.y * -1.0);
    col = mix(col, lens, drop.z);
  }
  gl_FragColor = vec4(col * uLight, 1.0);
}`;

export function createRainGlass(outside: THREE.Texture) {
  const uniforms = {
    tOutside: { value: outside },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uTime: { value: 0 },
    uAspect: { value: 1.6 },
    uLight: { value: 1 },
    /** Bokeh radius of the fogged glass, in units of screen height. */
    uBokeh: { value: 0.012 },
    /** Pane height in metres: keeps the drops at their real size whatever the window. */
    uSize: { value: 1 },
    /** Specular glint on each drop (HDR: survives the depth-of-field blur as a tiny highlight). */
    uGlint: { value: new THREE.Vector3(1.4, 1.3, 1.2) },
  };
  const material = new THREE.ShaderMaterial({ uniforms, vertexShader: vertex, fragmentShader: fragment });
  return { material, uniforms };
}
