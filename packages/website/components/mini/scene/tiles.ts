import * as THREE from "three/webgpu";
import { cap, slab, squircle } from "./shapes.ts";

/**
 * An app tile: a chunky squircle of bead-blasted aluminium with a clear glass top, the app's real icon set under
 * the glass. The group's origin is its centre of mass (the physics body's translation).
 */

export const TILE = { size: 0.074, base: 0.009, glass: 0.0115 } as const;
export const TILE_H = TILE.base + TILE.glass;

export interface Tile {
  group: THREE.Group;
  icon: THREE.MeshStandardMaterial;
  shadow: THREE.Mesh;
  setGlow(v: number): void;
  /** Contact shadow strength 0..1 (fades as the tile lifts). */
  setShadow(v: number): void;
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
    color: new THREE.Color("#c4c8ce"),
    metalness: 1,
    roughness: 0.3,
    roughnessMap: maps.roughness,
    normalMap: maps.normal,
    normalScale: new THREE.Vector2(0.12, 0.12),
    envMapIntensity: 2.3,
  });
  const glass = high
    ? new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        metalness: 0,
        roughness: 0.05,
        transmission: 1,
        thickness: TILE.glass * 0.7,
        ior: 1.52,
        clearcoat: 1,
        clearcoatRoughness: 0.04,
        clearcoatRoughnessMap: maps.smudge,
        specularIntensity: 1,
        // Thick low-iron glass: clear over the icon, a faint cool tint only along the long edge paths.
        attenuationColor: new THREE.Color("#dcefea"),
        attenuationDistance: 0.04,
      })
    : new THREE.MeshPhysicalMaterial({
        color: 0xffffff,
        metalness: 0,
        roughness: 0.04,
        transparent: true,
        opacity: 0.14,
        ior: 1.52,
        specularIntensity: 1,
        clearcoat: 1,
        clearcoatRoughness: 0.04,
        clearcoatRoughnessMap: maps.smudge,
        depthWrite: false,
      });
  const baseGeo = slab(squircle(s - 0.003, s - 0.003, 4.2), TILE.base, 0.0014, 3);
  baseGeo.translate(0, -TILE_H / 2, 0);
  const glassGeo = slab(squircle(s - 0.004, s - 0.004, 4.2), TILE.glass, 0.0034, 6);
  glassGeo.translate(0, -TILE_H / 2 + TILE.base - 0.0002, 0);
  const iconGeo = cap(squircle(s * 0.74, s * 0.74, 4.6, 64), -TILE_H / 2 + TILE.base + 0.0002);
  // Contact shadow: a tight dark core under the base (the weight) plus a wide soft falloff.
  const shadowGeo = new THREE.PlaneGeometry(s * 1.42, s * 1.42);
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
    emissiveIntensity: 0.22,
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
  const soft = new THREE.Mesh(
    kit.shadowGeo,
    new THREE.MeshBasicMaterial({
      color: 0,
      alphaMap: kit.shadowTex,
      transparent: true,
      opacity: 0.32,
      depthWrite: false,
    }),
  );
  soft.scale.setScalar(1.9);
  soft.renderOrder = 1;
  shadow.add(soft);
  return {
    group,
    icon,
    shadow,
    setGlow(v) {
      icon.emissiveIntensity = 0.22 + v * 0.9;
    },
    setShadow(v) {
      shadowMat.opacity = 0.82 * v * v;
      (soft.material as THREE.MeshBasicMaterial).opacity = 0.34 * v;
    },
  };
}
