import * as THREE from "three/webgpu";
import type { DayPart } from "../layout.ts";
import { drawWarm } from "./loading.ts";

/**
 * The light the metal and glass reflect: a studio-style room built around the Codex night-room panorama and
 * prefiltered once with PMREM. Seen from the desk: the window wall behind (the skyline plate, bright), a large soft
 * overhead panel and two thin strips (the crisp highlight lines along bevels), the warm lamp to the left, the room
 * panorama everywhere else, a dark floor. Without the panels, satin aluminium at night reads as dark bronze.
 */

const PANEL: Record<DayPart, { soft: number; strip: number; plate: number; lamp: number; room: number }> = {
  night: { soft: 0.9, strip: 1.7, plate: 2.2, lamp: 6, room: 0.9 },
  dawn: { soft: 0.85, strip: 1.5, plate: 1.6, lamp: 3, room: 1 },
  day: { soft: 0.8, strip: 1.4, plate: 1.3, lamp: 1.5, room: 1.1 },
  dusk: { soft: 0.85, strip: 1.5, plate: 1.6, lamp: 4.5, room: 1 },
};

function basic(
  map: THREE.Texture | null,
  color: THREE.ColorRepresentation,
  gain: number,
  side: THREE.Side = THREE.FrontSide,
) {
  const m = new THREE.MeshBasicMaterial({ map, side });
  m.color.set(color).multiplyScalar(gain);
  return m;
}

/** A vertical light-to-dark ramp (top bright): softboxes that read as a gradient on flat metal, not a flat tone. */
function ramp(stops: [number, string][], horizontal = false): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = horizontal ? 256 : 4;
  c.height = horizontal ? 4 : 256;
  const ctx = c.getContext("2d") as CanvasRenderingContext2D;
  const g = horizontal ? ctx.createLinearGradient(0, 0, 256, 0) : ctx.createLinearGradient(0, 0, 0, 256);
  for (const [at, col] of stops) g.addColorStop(at, col);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, c.width, c.height);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function panel(w: number, h: number, mat: THREE.Material, at: [number, number, number]) {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
  m.position.set(...at);
  m.lookAt(0, 0.05, 0);
  return m;
}

export async function buildEnvironment(
  renderer: THREE.WebGPURenderer,
  room: THREE.Texture | null,
  plate: THREE.Texture,
  part: DayPart,
): Promise<THREE.Texture> {
  const k = PANEL[part];
  const s = new THREE.Scene();
  if (room) {
    room.mapping = THREE.UVMapping;
    const sphere = new THREE.Mesh(new THREE.SphereGeometry(5, 48, 24), basic(room, 0xffffff, k.room, THREE.BackSide));
    // Turn the panorama so its window lines up with the real one (behind the desk, -z).
    sphere.rotation.y = Math.PI / 2;
    s.add(sphere);
  } else {
    s.background = new THREE.Color(0x101014);
  }
  // The window wall: the skyline itself, so the tiles' glass and the metal carry the city's colour.
  s.add(panel(4.4, 2.2, basic(plate, 0xffffff, k.plate), [0, 0.7, -2.2]));
  // A big soft overhead panel, bright towards the window and falling off towards the viewer: a flat lid seen from
  // a three-quarter view shows a soft gradient across it (the bead-blasted look), not one flat tone.
  const overhead = ramp([
    [0, "#ffffff"],
    [0.4, "#c4c2bf"],
    [0.8, "#7a7876"],
    [1, "#4a4846"],
  ]);
  const top = panel(3.2, 2.2, basic(overhead, 0xf6f8ff, k.soft), [0, 2.4, 0]);
  s.add(top);
  // Thin strips: the crisp highlight lines along the bevels and the chamfer.
  s.add(panel(3.2, 0.09, basic(null, 0xffffff, k.strip), [0, 1.9, -0.9]));
  s.add(panel(0.08, 2.4, basic(null, 0xf2f6ff, k.strip * 0.45), [2.1, 0.9, 0.9]));
  s.add(panel(0.06, 2.0, basic(null, 0xfff1e0, k.strip * 0.6), [-2.0, 0.9, 1.2]));
  // The window head (a lit soffit) right above the city: what a flat lid reflects from a three-quarter view.
  s.add(panel(3.8, 1.0, basic(null, 0xf4f2ee, k.soft * 1.5), [0, 1.4, -2.05]));
  // A lamp-lit wall behind the camera, tall enough that the front and side walls (which reflect slightly downwards)
  // pick up a warm gradient instead of the dark floor.
  // Near-neutral (a touch cool), so the aluminium reads silver; the lamp alone adds the warm accent.
  const wall = ramp([
    [0, "#5d636b"],
    [0.35, "#f4f7fb"],
    [0.75, "#c3c9d1"],
    [1, "#4a4f56"],
  ]);
  s.add(panel(5, 3.8, basic(wall, 0xffffff, k.soft * 0.95), [-0.2, -0.35, 2.3]));
  s.add(panel(2.6, 2.6, basic(wall, 0xeef3ff, k.soft * 0.55), [2.3, 0.1, 0.2]));
  s.add(panel(2.6, 2.6, basic(wall, 0xffffff, k.soft * 0.35), [-2.3, 0.1, 0.2]));
  // The lamp, warm, up and to the left.
  s.add(panel(0.5, 0.5, basic(null, 0xffc48a, k.lamp), [-1.6, 1.4, 0.8]));
  // A dark walnut floor so undersides stay dark but warm.
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(12, 12), basic(null, 0x120f0d, 1));
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -1.2;
  s.add(floor);
  (globalThis as { __envScene?: THREE.Scene }).__envScene = s;
  // Prefiltered once, with its shaders (the room, the blur and the GGX passes) compiled off the main thread.
  const pmrem = new THREE.PMREMGenerator(renderer);
  let rt: THREE.CubeRenderTarget | null = null;
  await drawWarm(renderer, () => {
    rt = pmrem.fromScene(s, 0.02, 0.1, 20, { renderTarget: rt });
  });
  pmrem.dispose();
  return (rt as unknown as THREE.CubeRenderTarget).texture;
}
