import * as THREE from "three/webgpu";

/**
 * Procedural forms shared by the devices and the tiles: superellipse ("squircle") outlines, bevelled slabs extruded
 * from them, and flat caps with 0..1 UVs for screens and icons. Units: metres.
 */

/** A superellipse |x/a|^n + |z/b|^n = 1 as a 2D shape (x right, y = -z forward). */
export function squircle(w: number, d: number, n = 5, segments = 96): THREE.Shape {
  const s = new THREE.Shape();
  const a = w / 2;
  const b = d / 2;
  for (let i = 0; i <= segments; i++) {
    const t = (i / segments) * Math.PI * 2;
    const c = Math.cos(t);
    const si = Math.sin(t);
    const x = a * Math.sign(c) * Math.abs(c) ** (2 / n);
    const y = b * Math.sign(si) * Math.abs(si) ** (2 / n);
    if (i === 0) s.moveTo(x, y);
    else s.lineTo(x, y);
  }
  return s;
}

/** A rounded rectangle shape with corner radius r. */
export function roundRect(w: number, d: number, r: number): THREE.Shape {
  const s = new THREE.Shape();
  const x = -w / 2;
  const y = -d / 2;
  s.moveTo(x + r, y);
  s.lineTo(x + w - r, y);
  s.absarc(x + w - r, y + r, r, -Math.PI / 2, 0, false);
  s.lineTo(x + w, y + d - r);
  s.absarc(x + w - r, y + d - r, r, 0, Math.PI / 2, false);
  s.lineTo(x + r, y + d);
  s.absarc(x + r, y + d - r, r, Math.PI / 2, Math.PI, false);
  s.lineTo(x, y + r);
  s.absarc(x + r, y + r, r, Math.PI, Math.PI * 1.5, false);
  return s;
}

/**
 * A slab of height h standing on y = 0 whose outer footprint is the shape (already sized to the outer size minus
 * the bevel). The bevel rounds the top and bottom edges so a highlight runs along them.
 */
export function slab(shape: THREE.Shape, h: number, bevel: number, segments = 4): THREE.BufferGeometry {
  const g = new THREE.ExtrudeGeometry(shape, {
    depth: Math.max(0.0001, h - bevel * 2),
    bevelEnabled: bevel > 0,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: segments,
    curveSegments: 48,
  });
  // Extruded along +z from -bevel to depth + bevel; stand it up so it runs from y = 0 to y = h.
  g.rotateX(-Math.PI / 2);
  g.translate(0, bevel, 0);
  g.computeVertexNormals();
  return g;
}

/** A flat face of the shape at height y facing up, UVs 0..1 across its bounding box (screens, icons). */
export function cap(shape: THREE.Shape, y = 0): THREE.BufferGeometry {
  const g = new THREE.ShapeGeometry(shape, 48);
  g.computeBoundingBox();
  const box = g.boundingBox as THREE.Box3;
  const pos = g.getAttribute("position");
  const uv = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    uv[i * 2] = (pos.getX(i) - box.min.x) / (box.max.x - box.min.x);
    uv[i * 2 + 1] = (pos.getY(i) - box.min.y) / (box.max.y - box.min.y);
  }
  g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  g.rotateX(-Math.PI / 2);
  g.translate(0, y, 0);
  return g;
}

/** Seeded random numbers (mulberry32). */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A soft blob shadow texture (alpha in red) for contact shadows under small objects. */
export function blobShadow(round = 0.3): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const ctx = c.getContext("2d") as CanvasRenderingContext2D;
  // Opaque black ground: the alpha map reads the green channel, so the falloff must live in the colour.
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, 128, 128);
  ctx.filter = "blur(12px)";
  ctx.fillStyle = "#fff";
  ctx.beginPath();
  ctx.roundRect(30, 30, 68, 68, 68 * round);
  ctx.fill();
  const t = new THREE.CanvasTexture(c);
  return t;
}
