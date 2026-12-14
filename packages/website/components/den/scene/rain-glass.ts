import * as THREE from "three";

/**
 * Rain on glass: the outside layers are rendered first (same camera) into `tOutside`; the glass samples that image
 * at its own screen position, fogged (a blurred mip) where it is dry and sharp-but-refracted through each drop.
 * Static beads plus sliding drops that clear a trail. Time comes from the scene clock, so the film is deterministic.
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
uniform float uFog;
varying vec2 vUv;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// Static beads that appear and fade at their own pace.
float beads(vec2 uv, float t) {
  vec2 g = uv * vec2(46.0 * uAspect, 46.0);
  vec2 id = floor(g);
  vec2 f = fract(g) - 0.5;
  float h = hash12(id);
  if (hash12(id + 5.3) > 0.42) return 0.0;
  vec2 off = vec2(hash12(id + 7.1), hash12(id + 3.7)) - 0.5;
  float r = mix(0.06, 0.34, pow(hash12(id + 1.3), 2.0));
  float life = fract(t * mix(0.03, 0.09, h) + h);
  float fade = smoothstep(0.0, 0.08, life) * smoothstep(1.0, 0.7, life);
  float d = length(f - off * 0.5);
  return smoothstep(r, 0.0, d) * fade;
}

// Sliding drops: one per column, falling with a wobble; returns (height, trail).
vec2 sliders(vec2 uv, float t) {
  vec2 g = uv * vec2(11.0 * uAspect, 2.2);
  float col = floor(g.x);
  float h = hash12(vec2(col, 11.0));
  float speed = mix(0.08, 0.22, h);
  float y = fract(g.y + t * speed + h * 9.0);
  float fx = fract(g.x) - 0.5 + sin(g.y * 9.0 + h * 20.0) * 0.08;
  // The drop sits near the bottom of its cell; the trail runs above it.
  float dropY = 0.12;
  vec2 p = vec2(fx * 3.5, (y - dropY) * 9.0);
  float d = length(p);
  float drop = smoothstep(0.55, 0.0, d);
  float trail = smoothstep(0.18, 0.0, abs(fx)) * smoothstep(dropY, dropY + 0.05, y) * smoothstep(0.9, 0.2, y);
  // Little beads left inside the trail.
  float bead = smoothstep(0.08, 0.0, length(vec2(fx * 3.5, (fract(y * 6.0) - 0.5) * 1.5))) * trail;
  return vec2(max(drop, bead * 0.8), trail);
}

float height(vec2 uv, out float trail) {
  vec2 s = sliders(uv, uTime);
  vec2 s2 = sliders(uv * 1.7 + 0.31, uTime * 0.8);
  trail = max(s.y, s2.y * 0.7);
  float b = max(beads(uv, uTime), beads(uv * 0.53 + 0.17, uTime * 0.7) * 0.9);
  return max(max(b, s.x), s2.x * 0.8);
}

void main() {
  vec2 screen = gl_FragCoord.xy / uResolution;
  float trail;
  float h0 = height(vUv, trail);
  float t2;
  vec2 e = vec2(0.0012, 0.0012 * uAspect);
  float hx = height(vUv + vec2(e.x, 0.0), t2);
  float hy = height(vUv + vec2(0.0, e.y), t2);
  vec2 n = vec2(hx - h0, hy - h0) / 0.02;
  float wet = smoothstep(0.02, 0.35, h0);
  // Drops act as small lenses: refract strongly, show the city sharp and flipped.
  vec2 refr = screen - n * 0.018 - (wet * (screen - 0.5)) * 0.0;
  float lodFog = uFog * (1.0 - trail * 0.6);
  vec3 fogged = textureLod(tOutside, screen, lodFog).rgb;
  vec3 sharp = textureLod(tOutside, refr, 1.0).rgb;
  vec3 col = mix(fogged, sharp, wet);
  // Bright rim on the drop where it faces the light from above.
  col += vec3(0.6, 0.7, 0.8) * pow(clamp(n.y * 0.5, 0.0, 1.0), 2.0) * wet * 0.25;
  // Condensation lifts the blacks a little and cools them.
  col = mix(col, col * 0.85 + vec3(0.010, 0.013, 0.018), (1.0 - wet) * (1.0 - trail));
  gl_FragColor = vec4(col * uLight, 1.0);
}`;

export function createRainGlass(outside: THREE.Texture) {
  const uniforms = {
    tOutside: { value: outside },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uTime: { value: 0 },
    uAspect: { value: 1.6 },
    uLight: { value: 1 },
    uFog: { value: 3.2 },
  };
  const material = new THREE.ShaderMaterial({ uniforms, vertexShader: vertex, fragmentShader: fragment });
  return { material, uniforms };
}
