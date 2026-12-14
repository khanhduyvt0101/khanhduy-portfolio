import * as THREE from "three";

/**
 * The Mac mini, procedural (no logo): a squircle footprint of 127 x 127 mm, 50 mm tall, built by sweeping a side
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
    // A touch of magenta against the olive the green LED and the neon leave on the lid.
    color: new THREE.Color("#cfc9d1"),
    metalness: 1,
    roughness: 0.3,
    roughnessMap: maps.roughness,
    normalMap: maps.normal,
    normalScale: new THREE.Vector2(0.05, 0.05),
    specularIntensity: 1,
    envMapIntensity: 1,
  });
  const { side, chamfer, lidInset } = sweptBody();
  const lid = cap(HALF - lidInset, MINI.height, true);
  for (const g of [side, chamfer, lid]) {
    const m = new THREE.Mesh(g, body);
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
  const lip = new THREE.MeshPhysicalMaterial({ color: 0x8a8d92, metalness: 1, roughness: 0.28 });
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
