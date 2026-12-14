import * as THREE from "three";
import { bayWorldPlaceholder, walnutPlaceholder, type WindowLayer, windowPlaceholder } from "./textures.ts";

/**
 * Generated stills (spec section 4: W1 window layers, W2 the same at dawn, D1 walnut, E1-E7 bay worlds) live in
 * `public/den/assets/` with a `manifest.json` from the asset pass. Every file that is missing falls back to a
 * procedural placeholder, so the scene always renders.
 */

export const ASSET_BASE = "/den/assets/";

/** The seven bays: one app each (owner's order), its screenshot in `public/den/shots/`, its world colours (E1-E7). */
export const BAYS = [
  { slug: "lofihood", world: ["#3a1a06", "#ff9a2e"], accent: "#ff4f1f", landscape: true },
  { slug: "cafesignal", world: ["#0b2a16", "#3dff7a"], accent: "#ffc56b", landscape: true },
  { slug: "campuscue", world: ["#0a1830", "#4aa8ff"], accent: "#e8f4ff", landscape: false },
  { slug: "spotterfuel", world: ["#2a0606", "#ff2d2d"], accent: "#ffe2d6", landscape: false },
  { slug: "wakearc", world: ["#1b1450", "#6a52ff"], accent: "#ffad7a", landscape: false },
  { slug: "movehalo", world: ["#1d2a06", "#b8ff2a"], accent: "#ff9b3d", landscape: false },
  { slug: "commentvia", world: ["#1c0a33", "#a046ff"], accent: "#ff3fb4", landscape: true },
] as const satisfies readonly { slug: string; world: [string, string]; accent: string; landscape: boolean }[];

export type BaySlug = (typeof BAYS)[number]["slug"];

export interface SceneTextures {
  window: Record<"night" | "dawn", Record<WindowLayer, THREE.Texture>>;
  walnut: THREE.Texture;
  worlds: THREE.Texture[];
  shots: THREE.Texture[];
  icons: THREE.Texture[];
}

/** All file names in a manifest, whatever its shape (array of names, {files:[...]}, {key: {file}}). */
export function manifestFiles(manifest: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      if (/\.(avif|webp|png|jpe?g)$/i.test(v)) out.push(v.split("/").pop() ?? v);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(manifest);
  return [...new Set(out)];
}

const LAYER_WORDS: Record<WindowLayer, RegExp> = {
  near: /wire|sign|line|near|fore/i,
  mid: /shop|house|mid|build/i,
  far: /sky|far|back|city/i,
};

/** Picks the file for a slot: `w1` + layer, `w2` + layer, `d1`, `e3`, ... Prefers webp/avif over png. */
export function pickFile(files: string[], prefix: string, layer?: WindowLayer): string | undefined {
  const pref = (f: string) => (/\.avif$/i.test(f) ? 0 : /\.webp$/i.test(f) ? 1 : 2);
  return files
    .filter(
      (f) =>
        f.toLowerCase().startsWith(`${prefix}-`) ||
        f.toLowerCase().startsWith(`${prefix}.`) ||
        f.toLowerCase() === prefix,
    )
    .filter((f) => !layer || LAYER_WORDS[layer].test(f))
    .filter((f) => !/-sm\.|thumb|preview/i.test(f))
    .sort((a, b) => pref(a) - pref(b))[0];
}

async function loadManifest(): Promise<string[]> {
  try {
    const res = await fetch(`${ASSET_BASE}manifest.json`);
    return res.ok ? manifestFiles(await res.json()) : [];
  } catch {
    return [];
  }
}

const loader = new THREE.TextureLoader();
function load(url: string, srgb = true): Promise<THREE.Texture | null> {
  return new Promise((resolve) => {
    loader.load(
      url,
      (t) => {
        if (srgb) t.colorSpace = THREE.SRGBColorSpace;
        t.anisotropy = 8;
        resolve(t);
      },
      undefined,
      () => resolve(null),
    );
  });
}

export async function loadSceneTextures(): Promise<SceneTextures> {
  const files = await loadManifest();
  const fileOr = async (name: string | undefined, fallback: () => THREE.Texture) =>
    (name ? await load(ASSET_BASE + name) : null) ?? fallback();
  const layers: WindowLayer[] = ["far", "mid", "near"];
  const windowSet = async (prefix: "w1" | "w2", dawn: boolean) => {
    const entries = await Promise.all(
      layers.map(async (l) => [l, await fileOr(pickFile(files, prefix, l), () => windowPlaceholder(l, dawn))] as const),
    );
    return Object.fromEntries(entries) as Record<WindowLayer, THREE.Texture>;
  };
  const [night, dawn, walnut, worlds, shots, icons] = await Promise.all([
    windowSet("w1", false),
    windowSet("w2", true),
    fileOr(pickFile(files, "d1"), walnutPlaceholder),
    Promise.all(BAYS.map((b, i) => fileOr(pickFile(files, `e${i + 1}`), () => bayWorldPlaceholder(b.world)))),
    Promise.all(BAYS.map(async (b) => (await load(`/den/shots/${b.slug}.webp`)) ?? new THREE.Texture())),
    Promise.all(BAYS.map(async (b) => (await load(`/den/icons/${b.slug}.webp`)) ?? new THREE.Texture())),
  ]);
  walnut.wrapS = walnut.wrapT = THREE.RepeatWrapping;
  return { window: { night, dawn }, walnut, worlds, shots, icons };
}
