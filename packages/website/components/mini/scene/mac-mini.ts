import * as THREE from "three/webgpu";
import { rng } from "./shapes.ts";

/**
 * The Mac mini, procedural (no logo; the look-dev of the Den concept): a squircle footprint of 127 x 127 mm, 50 mm tall, built by sweeping a side
 * profile around the outline so the edges get a two-stage bevel (a radius, then a crisp chamfer that catches a thin
 * highlight). The body is bead-blasted aluminium; the foot is a dark inset ring that makes it float on the desk.
 * Units: metres. The body sits on y = 0, centred on x/z, the front (ports, LED) faces +z.
 */

export const MINI = { size: 0.127, height: 0.05, foot: 0.0022, exponent: 5 } as const;
const HALF = MINI.size / 2;
const RING = 256;

/** Superellipse outline point and outward normal at angle `t`. */
function outline(t: number, half: number, n = MINI.exponent) {
  const c = Math.cos(t);
  const s = Math.sin(t);
  const x = half * Math.sign(c) * Math.abs(c) ** (2 / n);
  const z = half * Math.sign(s) * Math.abs(s) ** (2 / n);
  // Gradient of |x|^n + |z|^n gives the normal.
  const nx = Math.sign(x) * Math.abs(x / half) ** (n - 1);
  const nz = Math.sign(z) * Math.abs(z / half) ** (n - 1);
  const len = Math.hypot(nx, nz) || 1;
  return { x, z, nx: nx / len, nz: nz / len };
}

/**
 * Side profile, bottom to top: [inset from the outline, height] in metres. Two parts so the two-stage bevel keeps a
 * crisp edge: `body` (bottom roll, wall, the 2.1 mm top radius) and `chamfer` (a 0.75 mm flat facet onto the lid),
 * swept as separate meshes so their normals never blend and the chamfer catches its own thin highlight.
 */
function profile(): { body: [number, number][]; chamfer: [number, number][] } {
  const pts: [number, number][] = [];
  const h = MINI.height;
  const f = MINI.foot;
  // Bottom: a 3.2 mm radius rolling under towards the foot.
  const rb = 0.0032;
  for (let i = 0; i <= 10; i++) {
    const a = (Math.PI / 2) * (1 - i / 10);
    pts.push([rb - rb * Math.cos(a), f + rb - rb * Math.sin(a)]);
  }
  // Wall, then top stage 1: a 2.1 mm radius through 58 degrees.
  const rt = 0.0021;
  const top = h - 0.00042;
  for (let i = 0; i <= 12; i++) {
    const a = (i / 12) * ((58 * Math.PI) / 180);
    pts.push([rt - rt * Math.cos(a), top - rt + rt * Math.sin(a)]);
  }
  // Top stage 2: a crisp chamfer onto the flat lid.
  const [li, ly] = pts[pts.length - 1] as [number, number];
  return {
    body: pts,
    chamfer: [
      [li, ly],
      [li + 0.00075, h],
    ],
  };
}

function sweep(prof: [number, number][]): THREE.BufferGeometry {
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  let arc = 0;
  let prev = outline(0, HALF);
  for (let i = 0; i < RING; i++) {
    const o = outline((i / RING) * Math.PI * 2, HALF);
    arc += Math.hypot(o.x - prev.x, o.z - prev.z);
    prev = o;
    for (const [inset, y] of prof) {
      pos.push(o.x - o.nx * inset, y, o.z - o.nz * inset);
      uv.push(arc / 0.025, y / 0.025);
    }
  }
  const m = prof.length;
  for (let i = 0; i < RING; i++) {
    const a = i * m;
    const b = ((i + 1) % RING) * m;
    for (let j = 0; j < m - 1; j++) idx.push(a + j, a + j + 1, b + j, a + j + 1, b + j + 1, b + j);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

function sweptBody(): { side: THREE.BufferGeometry; chamfer: THREE.BufferGeometry; lidInset: number } {
  const prof = profile();
  return { side: sweep(prof.body), chamfer: sweep(prof.chamfer), lidInset: (prof.chamfer[1] as [number, number])[0] };
}

/** A flat superellipse cap facing +y (lid) or -y (base) at height y, with planar UVs in 5 cm tiles. */
function cap(half: number, y: number, up: boolean): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  for (let i = 0; i <= RING; i++) {
    const o = outline((i / RING) * Math.PI * 2, half);
    if (i === 0) shape.moveTo(o.x, -o.z);
    else shape.lineTo(o.x, -o.z);
  }
  const g = new THREE.ShapeGeometry(shape, 1);
  g.rotateX(-Math.PI / 2);
  if (!up) g.rotateX(Math.PI);
  g.translate(0, y, 0);
  const p = g.getAttribute("position");
  const uvs = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) {
    uvs[i * 2] = p.getX(i) / 0.025;
    uvs[i * 2 + 1] = p.getZ(i) / 0.025;
  }
  g.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  return g;
}

/** z of the front face at x (the squircle curves back towards the corners). */
export function frontZ(x: number): number {
  const n = MINI.exponent;
  return HALF * Math.max(0, 1 - Math.abs(x / HALF) ** n) ** (1 / n);
}

/** Where the status LED sits (front face, lower right), in the mini's local space. */
export const LED_LOCAL = new THREE.Vector3(0.046, 0.0105, frontZ(0.046) + 0.00015);

/** Places a flat +z mesh on the curved front face at (x, y), tangent to it, `lift` metres proud. */
function onFront(mesh: THREE.Object3D, x: number, y: number, lift: number) {
  const slope = (frontZ(x + 0.0005) - frontZ(x - 0.0005)) / 0.001;
  const yaw = -Math.atan(slope);
  mesh.rotation.y = yaw;
  mesh.position.set(x + Math.sin(yaw) * lift, y, frontZ(x) + Math.cos(yaw) * lift);
}

function capsule(w: number, h: number): THREE.ShapeGeometry {
  const s = new THREE.Shape();
  const r = h / 2;
  s.absarc(-w / 2 + r, 0, r, Math.PI / 2, (Math.PI * 3) / 2, false);
  s.absarc(w / 2 - r, 0, r, -Math.PI / 2, Math.PI / 2, false);
  return new THREE.ShapeGeometry(s, 12);
}

export interface MacMini {
  group: THREE.Group;
  body: THREE.MeshPhysicalMaterial;
  led: THREE.MeshBasicMaterial;
  /** LED power 0..1 and colour. */
  setLed(power: number, color: THREE.ColorRepresentation): void;
}

export function createMacMini(maps: { normal: THREE.Texture; roughness: THREE.Texture }): MacMini {
  const group = new THREE.Group();
  group.name = "mac-mini";
  const body = new THREE.MeshPhysicalMaterial({
    // Bead-blasted aluminium: light grey albedo (#c9ccd1), satin roughness; the look comes from what it reflects.
    color: new THREE.Color("#c9ccd1"),
    metalness: 1,
    roughness: 0.27,
    roughnessMap: maps.roughness,
    normalMap: maps.normal,
    normalScale: new THREE.Vector2(0.12, 0.12),
    specularIntensity: 1,
    envMapIntensity: 2.4,
  });
  const { side, chamfer, lidInset } = sweptBody();
  const lid = cap(HALF - lidInset, MINI.height, true);
  // The lid is the most bead-blasted face: rougher, so it gathers the broad overhead light into a soft sheen
  // instead of mirroring the dark night sky at grazing angles.
  const lidMat = body.clone();
  lidMat.roughness = 0.4;
  // No normal map on the lid: at phone distances the pitting pattern aliases into a visible grid.
  lidMat.normalMap = null;
  lidMat.roughnessMap = null;
  lidMat.envMapIntensity = 2.8;
  for (const [g, mat] of [
    [side, body],
    [chamfer, body],
    [lid, lidMat],
  ] as const) {
    const m = new THREE.Mesh(g, mat);
    m.castShadow = true;
    m.receiveShadow = true;
    group.add(m);
  }
  // Foot: a dark anodised ring under the body, and the bottom plate.
  const footMat = new THREE.MeshPhysicalMaterial({ color: 0x1a1b1d, metalness: 0.6, roughness: 0.55 });
  const footSide = new THREE.CylinderGeometry(0.052, 0.052, MINI.foot + 0.0008, 96, 1, true);
  footSide.translate(0, (MINI.foot + 0.0008) / 2, 0);
  group.add(new THREE.Mesh(footSide, footMat));
  const base = cap(HALF - 0.0032, MINI.foot, false);
  group.add(new THREE.Mesh(base, new THREE.MeshStandardMaterial({ color: 0x0c0c0d, roughness: 0.8 })));

  // Front ports: two USB-C capsules and the headphone jack, each a machined lip around a black hole.
  const lip = new THREE.MeshPhysicalMaterial({ color: 0x8a8d92, metalness: 1, roughness: 0.28, envMapIntensity: 1.2 });
  const hole = new THREE.MeshStandardMaterial({ color: 0x020203, roughness: 0.9 });
  const port = (x: number, w: number, h: number) => {
    const outer = new THREE.Mesh(capsule(w + 0.0007, h + 0.0007), lip);
    const inner = new THREE.Mesh(capsule(w, h), hole);
    onFront(outer, x, 0.0105, 0.00012);
    onFront(inner, x, 0.0105, 0.0002);
    group.add(outer, inner);
  };
  port(-0.034, 0.0084, 0.0026);
  port(-0.0225, 0.0084, 0.0026);
  port(-0.012, 0.0036, 0.0036);

  const led = new THREE.MeshBasicMaterial({ color: 0x000000, toneMapped: false });
  const ledMesh = new THREE.Mesh(new THREE.CircleGeometry(0.00065, 32), led);
  onFront(ledMesh, LED_LOCAL.x, LED_LOCAL.y, 0.00015);
  ledMesh.name = "led";
  group.add(ledMesh);
  const ledColor = new THREE.Color();
  return {
    group,
    body,
    led,
    setLed(power, color) {
      // HDR: far above the bloom threshold when on, so the bloom stays on the LED alone.
      led.color.copy(ledColor.set(color)).multiplyScalar(power * 40);
    },
  };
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
  // Plain arithmetic, no per-texel objects or closures: this runs on the main thread while the desk loads.
  for (let y = 0; y < size; y++) {
    const row = y * size;
    const up = ((y + 1) % size) * size;
    const down = ((y - 1 + size) % size) * size;
    for (let x = 0; x < size; x++) {
      const right = (x + 1) % size;
      const left = (x - 1 + size) % size;
      const nx = -((h[row + right] as number) - (h[row + left] as number)) * strength;
      const ny = -((h[up + x] as number) - (h[down + x] as number)) * strength;
      const len = Math.sqrt(nx * nx + ny * ny + 1);
      const o = (row + x) * 4;
      data[o] = ((nx / len) * 0.5 + 0.5) * 255;
      data[o + 1] = ((ny / len) * 0.5 + 0.5) * 255;
      data[o + 2] = ((1 / len) * 0.5 + 0.5) * 255;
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
  for (let y = 0; y < size; y++) {
    const rows = [((y - 1 + size) % size) * size, y * size, ((y + 1) % size) * size];
    for (let x = 0; x < size; x++) {
      const xl = (x - 1 + size) % size;
      const xr = (x + 1) % size;
      let s = 0;
      for (const b of rows) s += (pits[b + xl] as number) + (pits[b + x] as number) + (pits[b + xr] as number);
      soft[y * size + x] = s / 9;
    }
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
