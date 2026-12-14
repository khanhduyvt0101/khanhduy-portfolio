import * as THREE from "three/webgpu";
import { cap, slab, squircle } from "./shapes.ts";

/**
 * An app tile: a chunky squircle of bead-blasted aluminium with a clear glass top, the app's real icon set under
 * the glass. The group's origin is its centre of mass (the physics body's translation).
 */

export const TILE = { size: 0.074, base: 0.0105, glass: 0.008 } as const;
export const TILE_H = TILE.base + TILE.glass;

export interface Tile {
  group: THREE.Group;
  icon: THREE.MeshStandardMaterial;
  shadow: THREE.Mesh;
  setGlow(v: number): void;
}

export interface TileKit {
  base: THREE.MeshPhysicalMaterial;
  glass: THREE.MeshPhysicalMaterial;
  baseGeo: THREE.BufferGeometry;
  glassGeo: THREE.BufferGeometry;
  iconGeo: THREE.BufferGeometry;
  shadowGeo: THREE.BufferGeometry;
  shadowTex: THREE.Texture;
}

export function tileKit(
  high: boolean,
  maps: { normal: THREE.Texture; roughness: THREE.Texture; smudge: THREE.Texture | null },
  shadowTex: THREE.Texture,
): TileKit {
  const s = TILE.size;
  const base = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color("#c9ccd1"),
    metalness: 1,
    roughness: 0.3,
    roughnessMap: maps.roughness,
    envMapIntensity: 2.1,
  });
  const glass = high
    ? new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        metalness: 0,
        roughness: 0.06,
        transmission: 1,
        thickness: TILE.glass,
        ior: 1.52,
        clearcoat: 1,
        clearcoatRoughness: 0.04,
        clearcoatRoughnessMap: maps.smudge,
        specularIntensity: 1,
        attenuationColor: new THREE.Color("#dff3ff"),
        attenuationDistance: 0.05,
      })
    : new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        metalness: 0,
        roughness: 0.05,
        transparent: true,
        opacity: 0.22,
        clearcoat: 1,
        clearcoatRoughness: 0.05,
        clearcoatRoughnessMap: maps.smudge,
        depthWrite: false,
      });
  const baseGeo = slab(squircle(s - 0.003, s - 0.003, 4.2), TILE.base, 0.0014, 3);
  baseGeo.translate(0, -TILE_H / 2, 0);
  const glassGeo = slab(squircle(s - 0.005, s - 0.005, 4.2), TILE.glass, 0.0024, 5);
  glassGeo.translate(0, -TILE_H / 2 + TILE.base - 0.0002, 0);
  const iconGeo = cap(squircle(s * 0.74, s * 0.74, 4.6, 64), -TILE_H / 2 + TILE.base + 0.0002);
  const shadowGeo = new THREE.PlaneGeometry(s * 1.9, s * 1.9);
  shadowGeo.rotateX(-Math.PI / 2);
  return { base, glass, baseGeo, glassGeo, iconGeo, shadowGeo, shadowTex };
}

export function createTile(kit: TileKit, iconTex: THREE.Texture, name: string): Tile {
  const group = new THREE.Group();
  group.name = name;
  const base = new THREE.Mesh(kit.baseGeo, kit.base);
  base.castShadow = true;
  base.receiveShadow = true;
  const icon = new THREE.MeshStandardMaterial({
    map: iconTex,
    emissiveMap: iconTex,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 0.35,
    roughness: 0.5,
  });
  const face = new THREE.Mesh(kit.iconGeo, icon);
  const glass = new THREE.Mesh(kit.glassGeo, kit.glass);
  glass.castShadow = true;
  group.add(base, face, glass);
  for (const m of [base, face, glass]) m.userData.tile = name;
  const shadowMat = new THREE.MeshBasicMaterial({
    color: 0x000000,
    alphaMap: kit.shadowTex,
    transparent: true,
    opacity: 0.6,
    depthWrite: false,
  });
  const shadow = new THREE.Mesh(kit.shadowGeo, shadowMat);
  shadow.renderOrder = 1;
  return {
    group,
    icon,
    shadow,
    setGlow(v) {
      icon.emissiveIntensity = 0.35 + v * 0.9;
    },
  };
}
