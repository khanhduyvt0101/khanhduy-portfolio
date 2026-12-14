import * as THREE from "three/webgpu";
import type { DayPart } from "../layout.ts";

/**
 * The light the metal and glass reflect: a studio-style room built around the Codex night-room panorama and
 * prefiltered once with PMREM. Seen from the desk: the window wall behind (the skyline plate, bright), a large soft
 * overhead panel and two thin strips (the crisp highlight lines along bevels), the warm lamp to the left, the room
 * panorama everywhere else, a dark floor. Without the panels, satin aluminium at night reads as dark bronze.
 */

const PANEL: Record<DayPart, { soft: number; strip: number; plate: number; lamp: number; room: number }> = {
  night: { soft: 0.9, strip: 3.2, plate: 2.2, lamp: 6, room: 0.9 },
  dawn: { soft: 0.85, strip: 2.6, plate: 1.6, lamp: 3, room: 1 },
  day: { soft: 0.8, strip: 2.4, plate: 1.3, lamp: 1.5, room: 1.1 },
  dusk: { soft: 0.85, strip: 2.6, plate: 1.6, lamp: 4.5, room: 1 },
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

function panel(w: number, h: number, mat: THREE.Material, at: [number, number, number]) {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
  m.position.set(...at);
  m.lookAt(0, 0.05, 0);
  return m;
}

export function buildEnvironment(
  renderer: THREE.WebGPURenderer,
  room: THREE.Texture | null,
  plate: THREE.Texture,
  part: DayPart,
): THREE.Texture {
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
  // A big soft overhead panel and two thin strips: the bevel highlights.
  const top = panel(2.6, 1.4, basic(null, 0xfff3e6, k.soft), [0, 2.4, 0.3]);
  s.add(top);
  s.add(panel(3.2, 0.09, basic(null, 0xffffff, k.strip), [0, 1.9, -0.9]));
  s.add(panel(0.08, 2.4, basic(null, 0xf2f6ff, k.strip * 0.8), [2.1, 0.9, 0.9]));
  // The window head (a lit soffit) right above the city: what a flat lid reflects from a three-quarter view.
  s.add(panel(3.8, 0.55, basic(null, 0xf4f2ee, k.soft * 1.5), [0, 1.62, -2.05]));
  // A lamp-lit wall behind the camera: the front faces get a soft gradient instead of a void.
  s.add(panel(3.2, 1.6, basic(null, 0xffe0c0, k.soft * 0.85), [-0.3, 0.55, 2.3]));
  // The lamp, warm, up and to the left.
  s.add(panel(0.5, 0.5, basic(null, 0xffc48a, k.lamp), [-1.6, 1.4, 0.8]));
  // A dark floor so undersides stay dark.
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(12, 12), basic(null, 0x050505, 1));
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -0.8;
  s.add(floor);
  (globalThis as { __envScene?: THREE.Scene }).__envScene = s;
  const pmrem = new THREE.PMREMGenerator(renderer);
  const rt = pmrem.fromScene(s, 0.02, 0.1, 20);
  pmrem.dispose();
  return rt.texture;
}
