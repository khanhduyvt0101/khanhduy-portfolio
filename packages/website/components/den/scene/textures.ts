import * as THREE from "three";

/**
 * Procedural textures, seeded so every film frame and every visit draws the same pixels. The window layers, the
 * walnut and the bay worlds here are placeholders until the generated stills (W1, W2, D1, E1-E7) are wired through
 * `assets.ts`; the metal maps stay procedural.
 */

export function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function canvas(w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("2D canvas unavailable");
  return { c, ctx };
}

/** Tileable value noise height field (several octaves) -> Float32Array in 0..1. */
function noiseField(size: number, seed: number, octaves: [number, number][]): Float32Array {
  const out = new Float32Array(size * size);
  const r = rng(seed);
  for (const [cells, amp] of octaves) {
    const g = new Float32Array(cells * cells).map(() => r());
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const fx = (x / size) * cells;
        const fy = (y / size) * cells;
        const x0 = Math.floor(fx);
        const y0 = Math.floor(fy);
        const tx = fx - x0;
        const ty = fy - y0;
        const sx = tx * tx * (3 - 2 * tx);
        const sy = ty * ty * (3 - 2 * ty);
        const at = (i: number, j: number) => g[((j % cells) * cells + (i % cells)) | 0] as number;
        const a = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * sx;
        const b = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * sx;
        out[y * size + x] = (out[y * size + x] as number) + (a + (b - a) * sy) * amp;
      }
    }
  }
  return out;
}

function normalFromHeight(h: Float32Array, size: number, strength: number): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const v = (i: number, j: number) => h[((j + size) % size) * size + ((i + size) % size)] as number;
      const dx = (v(x + 1, y) - v(x - 1, y)) * strength;
      const dy = (v(x, y + 1) - v(x, y - 1)) * strength;
      const n = new THREE.Vector3(-dx, -dy, 1).normalize();
      const o = (y * size + x) * 4;
      data[o] = (n.x * 0.5 + 0.5) * 255;
      data[o + 1] = (n.y * 0.5 + 0.5) * 255;
      data[o + 2] = (n.z * 0.5 + 0.5) * 255;
      data[o + 3] = 255;
    }
  }
  const t = new THREE.DataTexture(data, size, size);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 8;
  t.needsUpdate = true;
  return t;
}

/** Bead-blast: fine isotropic pitting (normal) and faint handling smudges (roughness 0.3-0.42). */
export function beadBlastMaps(): { normal: THREE.DataTexture; roughness: THREE.DataTexture } {
  const size = 512;
  const r = rng(7);
  const pits = new Float32Array(size * size).map(() => r());
  // Blur the white noise once so pits are 2-3 texels: reads as sand, not as pixels.
  const soft = new Float32Array(size * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let s = 0;
      for (let j = -1; j <= 1; j++)
        for (let i = -1; i <= 1; i++) s += pits[((y + j + size) % size) * size + ((x + i + size) % size)] as number;
      soft[y * size + x] = s / 9;
    }
  const normal = normalFromHeight(soft, size, 2.2);
  const smudge = noiseField(256, 11, [
    [4, 0.5],
    [9, 0.3],
    [23, 0.2],
  ]);
  const rough = new Uint8Array(256 * 256 * 4);
  for (let i = 0; i < 256 * 256; i++) {
    // roughnessMap is read from G and multiplies material.roughness (0.35): 0.86..1.2 -> 0.30..0.42.
    const v = Math.min(255, (0.86 + (smudge[i] as number) * 0.34) * 212);
    rough[i * 4] = v;
    rough[i * 4 + 1] = v;
    rough[i * 4 + 2] = v;
    rough[i * 4 + 3] = 255;
  }
  const roughness = new THREE.DataTexture(rough, 256, 256);
  roughness.wrapS = roughness.wrapT = THREE.RepeatWrapping;
  roughness.minFilter = THREE.LinearMipmapLinearFilter;
  roughness.generateMipmaps = true;
  roughness.needsUpdate = true;
  return { normal, roughness };
}

/**
 * Desk finish: roughness 0.3-0.75 read from G (material.roughness = 1). Broad wiped patches and finer smudges, so
 * the window reflections break up the way they do on oiled walnut instead of sitting on a uniform coat.
 */
export function deskRoughness(): THREE.DataTexture {
  const size = 256;
  const f = noiseField(size, 31, [
    [3, 0.45],
    [7, 0.3],
    [19, 0.15],
    [41, 0.1],
  ]);
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const v = Math.min(255, (0.3 + Math.max(0, (f[i] as number) - 0.15) * 0.62) * 255);
    data.set([v, v, v, 255], i * 4);
  }
  const t = new THREE.DataTexture(data, size, size);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}

/** Milled aluminium for the corridor: fly-cut arcs (tileable normal map). */
export function milledNormal(): THREE.DataTexture {
  const size = 512;
  const h = new Float32Array(size * size);
  const r = rng(3);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      // Overlapping tool passes: arcs of a large radius, one pass per 64 px row.
      const row = Math.floor(y / 64);
      const cx = size / 2 + (row % 2) * 32;
      const d = Math.hypot(x - cx, y - row * 64 - 300);
      h[y * size + x] = Math.sin(d * 1.7) * 0.5 + 0.5 + r() * 0.15;
    }
  return normalFromHeight(h, size, 0.6);
}

/** Brushed aluminium: long fine streaks along u (pairs with `anisotropy` for the stretched highlights). */
export function brushedNormal(): THREE.DataTexture {
  const size = 512;
  const h = new Float32Array(size * size);
  const r = rng(11);
  const rowNoise = Array.from({ length: size }, () => r());
  for (let y = 0; y < size; y++) {
    const a = rowNoise[y] ?? 0;
    const b = rowNoise[(y + 1) % size] ?? 0;
    for (let x = 0; x < size; x++) h[y * size + x] = a * 0.7 + b * 0.3 + r() * 0.04;
  }
  return normalFromHeight(h, size, 0.35);
}

function toTexture(c: HTMLCanvasElement, srgb = true): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

/** Placeholder D1: dark walnut, long grain along x. */
export function walnutPlaceholder(): THREE.CanvasTexture {
  const { c, ctx } = canvas(1024, 512);
  const r = rng(21);
  ctx.fillStyle = "#3b2416";
  ctx.fillRect(0, 0, 1024, 512);
  for (let i = 0; i < 700; i++) {
    const y = r() * 512;
    const wob = r() * 8;
    ctx.strokeStyle = `rgba(${r() < 0.6 ? "14,7,3" : "110,70,40"},${0.12 + r() * 0.25})`;
    ctx.lineWidth = 1 + r() * 5;
    ctx.beginPath();
    for (let x = 0; x <= 1024; x += 32) ctx.lineTo(x, y + Math.sin(x / 120 + i) * wob);
    ctx.stroke();
  }
  const t = toTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

export type WindowLayer = "far" | "mid" | "near";

/**
 * Placeholder W1/W2 layers, drawn with alpha: far = skyline, mid = shophouses with lit windows, near = power lines
 * and blank signs. `dawn` = W2: lights off, pink-blue sky.
 */
export function windowPlaceholder(layer: WindowLayer, dawn: boolean): THREE.CanvasTexture {
  const W = 2048;
  const H = 1024;
  const { c, ctx } = canvas(W, H);
  const r = rng(layer === "far" ? 101 : layer === "mid" ? 202 : 303);
  if (layer === "far") {
    const sky = ctx.createLinearGradient(0, 0, 0, H);
    if (dawn) {
      sky.addColorStop(0, "#5f7fb8");
      sky.addColorStop(0.6, "#d9a3b4");
      sky.addColorStop(1, "#f3c7a0");
    } else {
      sky.addColorStop(0, "#0a1020");
      sky.addColorStop(0.6, "#2c2448");
      sky.addColorStop(1, "#6a3448");
    }
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, W, H);
    for (let x = 0; x < W; ) {
      const w = 40 + r() * 140;
      const h = H * (0.25 + r() * 0.4);
      ctx.fillStyle = dawn ? `rgba(70,80,110,${0.7 + r() * 0.2})` : `rgba(8,10,18,1)`;
      ctx.fillRect(x, H - h, w, h);
      if (!dawn)
        for (let k = 0; k < (w * h) / 900; k++) {
          ctx.fillStyle = r() < 0.6 ? "rgba(255,190,120,0.55)" : "rgba(120,220,230,0.45)";
          ctx.fillRect(x + r() * w, H - h + r() * h, 2, 3);
        }
      x += w + r() * 10;
    }
  } else if (layer === "mid") {
    for (let x = -20; x < W; ) {
      const w = 160 + r() * 120;
      const h = H * (0.45 + r() * 0.3);
      const top = H - h;
      ctx.fillStyle = dawn ? "#8d8798" : "#1c1820";
      ctx.fillRect(x, top, w - 6, h);
      for (let fy = top + 30; fy < H - 60; fy += 70)
        for (let fx = x + 18; fx < x + w - 40; fx += 52) {
          const lit = !dawn && r() < 0.65;
          ctx.fillStyle = lit ? (r() < 0.7 ? "#ffb86b" : "#7fe7e0") : dawn ? "#8a8794" : "#1d1a20";
          ctx.fillRect(fx, fy, 30, 40);
        }
      if (r() < 0.7) {
        // A blank lightbox sign (no text).
        const sw = 70 + r() * 60;
        ctx.fillStyle = dawn ? "#9a8f90" : r() < 0.5 ? "#ff3d6e" : "#20e3c8";
        ctx.fillRect(x + r() * (w - sw), top + h * (0.3 + r() * 0.4), sw, 30 + r() * 40);
      }
      x += w;
    }
  } else {
    ctx.lineCap = "round";
    for (let i = 0; i < 26; i++) {
      const y0 = H * (0.08 + r() * 0.5);
      const sag = 30 + r() * 120;
      ctx.strokeStyle = dawn ? "rgba(40,40,52,0.9)" : "rgba(4,4,6,0.95)";
      ctx.lineWidth = 2 + r() * 5;
      ctx.beginPath();
      ctx.moveTo(-10, y0 + (r() - 0.5) * 200);
      ctx.quadraticCurveTo(W / 2 + (r() - 0.5) * 600, y0 + sag, W + 10, y0 + (r() - 0.5) * 200);
      ctx.stroke();
    }
    for (let i = 0; i < 5; i++) {
      ctx.fillStyle = dawn ? "#7c7480" : (["#ff4f7a", "#ffb347", "#2fe0d0", "#9d6bff"][i % 4] ?? "#fff");
      ctx.fillRect(r() * W, H * (0.55 + r() * 0.3), 50 + r() * 60, 120 + r() * 160);
    }
  }
  return toTexture(c);
}

/** Placeholder E1-E7: a wide soft gradient in the bay's colour (only ever used blurred, as light). */
export function bayWorldPlaceholder(colors: [string, string]): THREE.CanvasTexture {
  const { c, ctx } = canvas(512, 256);
  const g = ctx.createLinearGradient(0, 0, 512, 256);
  g.addColorStop(0, colors[0]);
  g.addColorStop(1, colors[1]);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 512, 256);
  const r = rng(colors[0].length * 31 + colors[1].charCodeAt(1));
  for (let i = 0; i < 40; i++) {
    const cx = r() * 512;
    const cy = r() * 256;
    const rad = ctx.createRadialGradient(cx, cy, 0, cx, cy, 30 + r() * 90);
    rad.addColorStop(0, "rgba(255,240,220,0.35)");
    rad.addColorStop(1, "rgba(255,240,220,0)");
    ctx.fillStyle = rad;
    ctx.fillRect(0, 0, 512, 256);
  }
  return toTexture(c);
}

/**
 * A blurred rounded-square shadow (alpha in the texture) for a footprint of `size` metres on a plane of `plane`
 * metres: `blur` is the softness in metres. Two of these under the Mac mini give the tight contact line and the
 * soft ambient-occlusion ring on the desk.
 */
export function squircleShadow(size: number, plane: number, blur: number, opacity: number): THREE.CanvasTexture {
  const px = 512;
  const { c, ctx } = canvas(px, px);
  const s = px / plane;
  const w = size * s;
  const o = (px - w) / 2;
  ctx.filter = `blur(${Math.max(0.5, blur * s)}px)`;
  ctx.fillStyle = `rgba(0,0,0,${opacity})`;
  ctx.beginPath();
  ctx.roundRect(o, o, w, w, w * 0.2);
  ctx.fill();
  return toTexture(c, false);
}

/** Soft contact shadow under an object (multiply-ish dark radial). */
export function contactShadow(): THREE.CanvasTexture {
  const { c, ctx } = canvas(256, 256);
  const g = ctx.createRadialGradient(128, 128, 30, 128, 128, 128);
  g.addColorStop(0, "rgba(0,0,0,0.9)");
  g.addColorStop(0.55, "rgba(0,0,0,0.45)");
  g.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 256);
  return toTexture(c, false);
}
