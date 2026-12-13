"use client";

import { ContactShadows, PerformanceMonitor, RoundedBox, useAnimations, useGLTF } from "@react-three/drei";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { type ReactNode, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { DefaultLoadingManager, type Group, type Mesh, type Object3D, Vector3 } from "three";
import { NightWindow, palette, Signature } from "~/components/room/room-decor";
import { room } from "~/components/room/room-state";
import { drawCard, drawMac, drawPhone, type ScreenItem, useScreen } from "~/components/room/screen-canvas";

export type { ScreenItem } from "~/components/room/screen-canvas";

export interface RoomSceneProps {
  lite: boolean;
  mac: ScreenItem[];
  ios: ScreenItem[];
  /** Web apps, pinned to the cork board. */
  web: ScreenItem[];
}

// Report asset progress to the (three-free) loader in the main bundle.
DefaultLoadingManager.onProgress = (_url, loaded, total) => {
  room.progress = Math.max(room.progress, (loaded / Math.max(1, total)) * 100);
};

const S = 2; // Kenney furniture is modelled at half scale.
const DESK_TOP = 0.384 * S;
const M = (name: string) => `/models/${name}.glb`;

/** Loads a Kenney model, enables shadows and returns a fresh clone. */
function useModel(name: string): Object3D {
  const { scene } = useGLTF(M(name));
  return useMemo(() => {
    const clone = scene.clone(true);
    clone.traverse((child) => {
      const mesh = child as Mesh;
      if (mesh.isMesh) {
        mesh.castShadow = true;
        mesh.receiveShadow = true;
      }
    });
    return clone;
  }, [scene]);
}

function Model({
  name,
  position,
  rotation = 0,
  scale = S,
}: {
  name: string;
  position: [number, number, number];
  rotation?: number;
  scale?: number;
}): ReactNode {
  const object = useModel(name);
  return <primitive object={object} position={position} rotation={[0, rotation, 0]} scale={scale} />;
}

function MacScreen({ items }: { items: ScreenItem[] }): ReactNode {
  const texture = useScreen(1024, 620, items, () => room.mac, drawMac);
  return (
    <mesh position={[0, DESK_TOP + 0.355, -1.935]}>
      <planeGeometry args={[0.7, 0.42]} />
      <meshBasicMaterial map={texture} toneMapped={false} />
    </mesh>
  );
}

function Phone({ items }: { items: ScreenItem[] }): ReactNode {
  const group = useRef<Group>(null);
  const texture = useScreen(512, 1024, items, () => room.ios, drawPhone);
  const rest = useMemo(() => new Vector3(0.55, DESK_TOP + 0.012, -1.62), []);
  const up = useMemo(() => new Vector3(0.62, DESK_TOP + 0.26, -1.6), []);
  useFrame((state, delta) => {
    const g = group.current;
    if (!g) return;
    const k = Math.min(1, delta * 4);
    const lift = room.phoneLift;
    g.position.lerp(rest.clone().lerp(up, lift), k);
    const t = state.clock.elapsedTime;
    g.rotation.x += (-Math.PI / 2 + lift * (Math.PI / 2 - 0.25) - g.rotation.x) * k;
    g.rotation.z += (0.35 * (1 - lift) + Math.sin(t * 0.8) * 0.03 * lift - g.rotation.z) * k;
    g.position.y += Math.sin(t * 1.4) * 0.004 * lift;
  });
  return (
    <group ref={group} position={rest.toArray()} rotation={[-Math.PI / 2, 0, 0.35]}>
      <RoundedBox args={[0.17, 0.34, 0.016]} castShadow radius={0.02} smoothness={3}>
        <meshStandardMaterial color="#23222b" metalness={0.4} roughness={0.35} />
      </RoundedBox>
      <mesh position={[0, 0, 0.0085]}>
        <planeGeometry args={[0.155, 0.325]} />
        <meshBasicMaterial map={texture} toneMapped={false} />
      </mesh>
    </group>
  );
}

function BoardCard({ items, index }: { items: ScreenItem[]; index: number }): ReactNode {
  /** Offset from the board's centre in card slots, so any number of cards stays centred. */
  const slot = index - (items.length - 1) / 2;
  const group = useRef<Group>(null);
  const texture = useScreen(512, 420, items, () => index, drawCard);
  useFrame((state, delta) => {
    const card = group.current;
    if (!card) return;
    const k = Math.min(1, delta * 5);
    const active = room.web === index;
    card.position.z += ((active ? 0.08 : 0.035) - card.position.z) * k;
    const s = active ? 1.08 : 1;
    card.scale.x += (s - card.scale.x) * k;
    card.scale.y += (s - card.scale.y) * k;
    card.rotation.z = slot * 0.06 + Math.sin(state.clock.elapsedTime * 0.7 + index) * 0.01;
  });
  return (
    <group position={[slot * 0.56, slot === 0 ? 0.04 : -0.03, 0.035]} ref={group}>
      <mesh castShadow>
        <planeGeometry args={[0.46, 0.38]} />
        <meshStandardMaterial map={texture} />
      </mesh>
      <mesh position={[0, 0.17, 0.01]}>
        <sphereGeometry args={[0.018, 12, 12]} />
        <meshStandardMaterial color="#e2574c" />
      </mesh>
    </group>
  );
}

function ProjectBoard({ items }: { items: ScreenItem[] }): ReactNode {
  return (
    <group position={[1.35, 1.75, -2.47]}>
      <mesh castShadow receiveShadow>
        <boxGeometry args={[1.75, 0.95, 0.04]} />
        <meshStandardMaterial color={palette.cork} roughness={0.95} />
      </mesh>
      {items.map((item, i) => (
        <BoardCard index={i} items={items} key={item.label} />
      ))}
    </group>
  );
}

function Character(): ReactNode {
  const group = useRef<Group>(null);
  const { scene, animations } = useGLTF(M("character-male-f"));
  const { actions } = useAnimations(animations, group);
  const current = useRef<string>("");
  useEffect(() => {
    scene.traverse((child) => {
      const mesh = child as Mesh;
      if (mesh.isMesh) mesh.castShadow = true;
    });
  }, [scene]);
  useFrame(() => {
    const next = room.wave ? "emote-yes" : "sit";
    if (next === current.current) return;
    const action = actions[next];
    if (!action) return;
    const prev = current.current ? actions[current.current] : undefined;
    action.reset().fadeIn(0.4).play();
    prev?.fadeOut(0.4);
    current.current = next;
  });
  return (
    <group ref={group} position={[-0.12, 0.47, -0.84]} rotation={[0, Math.PI, 0]} scale={1.05}>
      <primitive object={scene} />
    </group>
  );
}

function Room({ mac, ios, web }: Omit<RoomSceneProps, "lite">): ReactNode {
  return (
    <group>
      {/* Shell: floor and two walls, a cut-away diorama */}
      <mesh position={[0, -0.05, 0]} receiveShadow>
        <boxGeometry args={[5, 0.1, 5]} />
        <meshStandardMaterial color={palette.floor} roughness={0.8} />
      </mesh>
      <mesh position={[0, 1.5, -2.55]} receiveShadow>
        <boxGeometry args={[5, 3, 0.1]} />
        <meshStandardMaterial color={palette.wall} roughness={0.9} />
      </mesh>
      <mesh position={[-2.55, 1.5, 0]} receiveShadow>
        <boxGeometry args={[0.1, 3, 5.2]} />
        <meshStandardMaterial color={palette.wallSide} roughness={0.9} />
      </mesh>
      {/* Skirting */}
      <mesh position={[0, 0.05, -2.48]}>
        <boxGeometry args={[5, 0.1, 0.04]} />
        <meshStandardMaterial color={palette.trim} />
      </mesh>
      <mesh position={[-2.48, 0.05, 0]}>
        <boxGeometry args={[0.04, 0.1, 5]} />
        <meshStandardMaterial color={palette.trim} />
      </mesh>

      <NightWindow />
      <Signature />

      <Model name="rugRound" position={[-0.92, 0.003, 0.7]} />
      <Model name="desk" position={[-0.73, 0, -1.74]} />
      <Model name="computerScreen" position={[-0.39, DESK_TOP, -1.92]} />
      <MacScreen items={mac} />
      <Model name="computerKeyboard" position={[-0.28, DESK_TOP, -1.5]} />
      <Model name="computerMouse" position={[0.3, DESK_TOP, -1.5]} />
      <Model name="lampRoundTable" position={[-0.72, DESK_TOP, -1.95]} rotation={0.4} />
      <Model name="plantSmall2" position={[-0.55, DESK_TOP, -1.55]} scale={1.2} />
      <Phone items={ios} />
      <Model name="chairDesk" position={[0, 0, -0.95]} rotation={Math.PI} />
      <Character />

      <Model name="sideTable" position={[0.85, 0, -2.08]} />
      <Model name="speakerSmall" position={[1.22, DESK_TOP, -2.08]} rotation={-0.25} />
      <Model name="books" position={[1.62, DESK_TOP, -2.2]} rotation={-0.2} />

      <ProjectBoard items={web} />

      <Model name="bookcaseOpenLow" position={[-2.45, 0, 0.45]} rotation={Math.PI / 2} />
      <Model name="books" position={[-2.3, 0.8, 0.0]} rotation={Math.PI / 2} />
      <Model name="plantSmall1" position={[-2.2, 0.8, 0.55]} />
      <Model name="pottedPlant" position={[-2.15, 0, -2.0]} />
      <Model name="lampRoundFloor" position={[-2.1, 0, 1.6]} />
      <Model name="loungeChair" position={[-1.9, 0, 2.2]} rotation={Math.PI / 2 + 0.5} />
    </group>
  );
}

/** Compiles every material up front, then tells the loader the room is ready. */
function Ready(): ReactNode {
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);
  const camera = useThree((s) => s.camera);
  const frames = useRef(0);
  useEffect(() => {
    gl.compile(scene, camera);
  }, [gl, scene, camera]);
  useFrame(() => {
    frames.current += 1;
    if (frames.current === 3) {
      room.progress = 100;
      room.firstFrame = true;
    }
  });
  return null;
}

function Rig(): ReactNode {
  const target = useMemo(() => new Vector3(), []);
  const look = useMemo(() => new Vector3(-0.2, 0.9, -1.2), []);
  const width = useThree((s) => s.size.width);
  const height = useThree((s) => s.size.height);
  useFrame((state, delta) => {
    const c = room.camera;
    // Portrait screens back the camera off along its view direction.
    const aspect = width / height;
    const back = aspect < 1 ? 1 + (1 - aspect) * 1.1 : 1;
    target.set(
      c.tx + (c.px - c.tx) * back + room.pointer.x * 0.12,
      c.ty + (c.py - c.ty) * back + room.pointer.y * 0.08,
      c.tz + (c.pz - c.tz) * back,
    );
    const k = room.reducedMotion ? 1 : 1 - Math.exp(-delta * 3.2);
    state.camera.position.lerp(target, k);
    look.x += (c.tx - look.x) * k;
    look.y += (c.ty - look.y) * k;
    look.z += (c.tz - look.z) * k;
    state.camera.lookAt(look);
  });
  return null;
}

export default function RoomScene({ lite, ...content }: RoomSceneProps): ReactNode {
  const maxDpr = lite ? 1.5 : 2;
  const [dpr, setDpr] = useState(maxDpr);
  return (
    <Canvas
      camera={{ position: [4.4, 3.1, 4.8], fov: 35, near: 0.05, far: 60 }}
      dpr={dpr}
      gl={{ antialias: true, powerPreference: "high-performance" }}
      shadows={lite ? false : "soft"}
    >
      {/* Step resolution down on slow devices, back up when they recover. */}
      <PerformanceMonitor onDecline={() => setDpr(1)} onIncline={() => setDpr(maxDpr)} />
      <color args={["#1d2430"]} attach="background" />
      <fog args={["#1d2430", 9, 18]} attach="fog" />
      <hemisphereLight args={["#ffe2c4", "#2a2440", 1.1]} />
      <directionalLight
        castShadow
        color="#ffe9d6"
        intensity={1.6}
        position={[4, 6, 3]}
        shadow-bias={-0.0004}
        shadow-camera-bottom={-4}
        shadow-camera-left={-4}
        shadow-camera-right={4}
        shadow-camera-top={4}
        shadow-mapSize={[1024, 1024]}
      />
      <pointLight color="#ffb86b" decay={2} distance={4} intensity={2.4} position={[-0.6, DESK_TOP + 0.55, -1.85]} />
      <pointLight color="#7da8ff" decay={2} distance={5} intensity={1.6} position={[-2.0, 1.7, -0.9]} />
      <pointLight color="#9be7ff" decay={2} distance={2} intensity={0.8} position={[0, DESK_TOP + 0.4, -1.7]} />
      <Suspense fallback={null}>
        <Room {...content} />
        <Ready />
        <ContactShadows frames={1} opacity={0.35} position={[0, 0.002, 0]} scale={6} blur={2.4} far={2} />
      </Suspense>
      <Rig />
    </Canvas>
  );
}

for (const name of [
  "desk",
  "computerScreen",
  "computerKeyboard",
  "computerMouse",
  "chairDesk",
  "lampRoundTable",
  "plantSmall1",
  "plantSmall2",
  "pottedPlant",
  "bookcaseOpenLow",
  "books",
  "speakerSmall",
  "rugRound",
  "lampRoundFloor",
  "sideTable",
  "loungeChair",
  "character-male-f",
]) {
  useGLTF.preload(M(name));
}
