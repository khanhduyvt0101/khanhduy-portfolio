import * as THREE from "three";

/**
 * Pointer life of the bay slabs on the high tier: the slab under the pointer tilts towards it on a spring (stiffness
 * 120, damping 18, unit mass) and a click on a slab opens its app. The WebGL canvas sits under the HTML and takes no
 * pointer events, so this listens on the window and raycasts; clicks on real HTML controls are left alone.
 *
 * Expects from the stage: `slabs` (one `THREE.Group` per bay, in bay order) and the `camera` it renders with. The
 * tilt is added on top of each slab's rotation at attach time, so the stage must not rewrite slab rotations per frame.
 */
export interface SlabHost {
  slabs: THREE.Group[];
  camera: THREE.PerspectiveCamera;
}

export interface SlabInteraction {
  /** Advances the springs; call once per animation frame before rendering. `enabled` = the corridor is on screen. */
  update(dt: number, enabled: boolean): void;
  dispose(): void;
}

const STIFFNESS = 120;
const DAMPING = 18;
const MAX_TILT = 0.22;

interface Spring {
  x: number;
  v: number;
}

const step = (s: Spring, target: number, dt: number) => {
  const a = -STIFFNESS * (s.x - target) - DAMPING * s.v;
  s.v += a * dt;
  s.x += s.v * dt;
};

export function attachSlabInteraction(
  host: SlabHost,
  hrefs: readonly string[],
  canvas: HTMLCanvasElement,
): SlabInteraction {
  const base = host.slabs.map((g) => g.rotation.clone());
  const springs = host.slabs.map(() => ({ x: { x: 0, v: 0 }, y: { x: 0, v: 0 } }));
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let pointer: { x: number; y: number } | null = null;
  let active = false;
  let hovered = -1;
  let lastCursor = "";

  const toNdc = (clientX: number, clientY: number) => {
    const r = canvas.getBoundingClientRect();
    ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
  };

  const pick = (): number => {
    ray.setFromCamera(ndc, host.camera);
    const hit = ray.intersectObjects(host.slabs, true)[0];
    if (!hit) return -1;
    return host.slabs.findIndex((g) => {
      let o: THREE.Object3D | null = hit.object;
      while (o) {
        if (o === g) return true;
        o = o.parent;
      }
      return false;
    });
  };

  const onMove = (e: PointerEvent) => {
    if (e.pointerType === "touch") return;
    pointer = { x: e.clientX, y: e.clientY };
  };
  const onLeave = () => {
    pointer = null;
  };
  const onClick = (e: MouseEvent) => {
    if (!active || e.defaultPrevented || (e.target as Element | null)?.closest?.("a, button, input, label")) return;
    toNdc(e.clientX, e.clientY);
    const i = pick();
    const href = i >= 0 ? hrefs[i] : undefined;
    if (href) window.open(href, "_blank", "noopener,noreferrer");
  };
  addEventListener("pointermove", onMove, { passive: true });
  document.addEventListener("pointerleave", onLeave);
  addEventListener("click", onClick);

  return {
    update(dt, enabled) {
      active = enabled;
      hovered = -1;
      let tx = 0;
      let ty = 0;
      if (enabled && pointer) {
        toNdc(pointer.x, pointer.y);
        hovered = pick();
        tx = -ndc.y * MAX_TILT;
        ty = ndc.x * MAX_TILT;
      }
      const cursor = hovered >= 0 ? "pointer" : "";
      if (cursor !== lastCursor) document.documentElement.style.cursor = lastCursor = cursor;
      const h = Math.min(dt, 1 / 30);
      host.slabs.forEach((g, i) => {
        const s = springs[i];
        const b = base[i];
        if (!s || !b) return;
        step(s.x, i === hovered ? tx : 0, h);
        step(s.y, i === hovered ? ty : 0, h);
        g.rotation.set(b.x + s.x.x, b.y + s.y.x, b.z);
      });
    },
    dispose() {
      removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerleave", onLeave);
      removeEventListener("click", onClick);
      document.documentElement.style.cursor = "";
      host.slabs.forEach((g, i) => {
        const b = base[i];
        if (b) g.rotation.copy(b);
      });
    },
  };
}
