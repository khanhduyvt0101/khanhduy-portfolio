"use client";

import { type ReactNode, useMemo } from "react";
import { CanvasTexture, SRGBColorSpace } from "three";

/** Static decor of the room (night window, signature) and its palette, split out of room-scene.tsx unchanged. */
export const palette = {
  wall: "#a9bfae",
  wallSide: "#9cb3a2",
  floor: "#7a4f35",
  trim: "#efe6d8",
  cork: "#b8875a",
  night: "#1a2442",
};

export function NightWindow(): ReactNode {
  const texture = useMemo(() => {
    const c = document.createElement("canvas");
    c.width = 512;
    c.height = 360;
    const ctx = c.getContext("2d");
    if (ctx) {
      const sky = ctx.createLinearGradient(0, 0, 0, c.height);
      sky.addColorStop(0, "#141c3a");
      sky.addColorStop(0.7, "#40306a");
      sky.addColorStop(1, "#c86f7a");
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.fillStyle = "#fff6d8";
      ctx.beginPath();
      ctx.arc(400, 70, 26, 0, Math.PI * 2);
      ctx.fill();
      let seed = 7;
      const rand = () => {
        seed = (seed * 16807) % 2147483647;
        return seed / 2147483647;
      };
      for (let layer = 0; layer < 2; layer++) {
        let x = -10;
        while (x < c.width) {
          const bw = 30 + rand() * 50;
          const bh = (layer === 0 ? 120 : 70) + rand() * (layer === 0 ? 150 : 90);
          ctx.fillStyle = layer === 0 ? "#252a4d" : "#161a33";
          ctx.fillRect(x, c.height - bh, bw, bh);
          for (let wy = c.height - bh + 10; wy < c.height - 8; wy += 14) {
            for (let wx = x + 6; wx < x + bw - 8; wx += 11) {
              if (rand() > 0.62) {
                ctx.fillStyle = rand() > 0.8 ? "#7de3ff" : "#ffd48a";
                ctx.fillRect(wx, wy, 5, 7);
              }
            }
          }
          x += bw + 4;
        }
      }
    }
    const t = new CanvasTexture(c);
    t.colorSpace = SRGBColorSpace;
    return t;
  }, []);
  return (
    <group position={[-2.47, 1.65, -0.9]} rotation={[0, Math.PI / 2, 0]}>
      <mesh>
        <planeGeometry args={[1.7, 1.15]} />
        <meshBasicMaterial map={texture} toneMapped={false} />
      </mesh>
      {/* Frame and mullions */}
      {[
        [0, 0.6, 1.82, 0.07],
        [0, -0.6, 1.82, 0.07],
        [-0.88, 0, 0.07, 1.27],
        [0.88, 0, 0.07, 1.27],
        [0, 0, 0.04, 1.2],
      ].map(([x = 0, y = 0, w = 0, h = 0]) => (
        <mesh castShadow key={`${x}-${y}`} position={[x, y, 0.03]}>
          <boxGeometry args={[w, h, 0.06]} />
          <meshStandardMaterial color={palette.trim} />
        </mesh>
      ))}
      <mesh position={[0, -0.66, 0.08]}>
        <boxGeometry args={[1.9, 0.05, 0.18]} />
        <meshStandardMaterial color={palette.trim} />
      </mesh>
    </group>
  );
}

export function Signature(): ReactNode {
  const texture = useMemo(() => {
    const c = document.createElement("canvas");
    c.width = 512;
    c.height = 200;
    const ctx = c.getContext("2d");
    if (ctx) {
      ctx.fillStyle = "#fbf8f2";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.translate(80, 20);
      ctx.scale(2, 2.4);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = 5;
      ctx.strokeStyle = "#1c1b29";
      ctx.stroke(
        new Path2D(
          "M17.5 43.5c3.6-12.9 8.8-24 17-31.1M29.5 32.6c13.5-14.5 27.3-22 34-15.7 6.2 5.9-10.2 15.4-33.1 18.8 12.9.4 23.3 4.9 31.4 12.5M77.5 46.2c4.9-13.7 10.4-25 18.1-33.7m-5.1 10.7c17.5-11.1 41.3-8.7 49.5 5.8 9.9 17.4-13.8 29-38.2 21.4-13.3-4.1-17.3-14.9-8.3-20.2",
        ),
      );
      ctx.strokeStyle = "#14b8a6";
      ctx.stroke(new Path2D("M138.7 33.3c9.4-.8 17.8-4.5 25-10.9"));
    }
    const t = new CanvasTexture(c);
    t.colorSpace = SRGBColorSpace;
    return t;
  }, []);
  return (
    <group position={[-0.25, 1.95, -2.47]}>
      <mesh castShadow>
        <boxGeometry args={[0.98, 0.42, 0.04]} />
        <meshStandardMaterial color="#2b2a35" />
      </mesh>
      <mesh position={[0, 0, 0.022]}>
        <planeGeometry args={[0.9, 0.35]} />
        <meshStandardMaterial map={texture} />
      </mesh>
    </group>
  );
}
