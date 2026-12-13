"use client";

import { useFrame } from "@react-three/fiber";
import { useEffect, useMemo, useRef } from "react";
import { CanvasTexture, SRGBColorSpace } from "three";

/** Canvas-drawn screens of the room (Mac, iPhone, project cards), split out of room-scene.tsx unchanged. */

export interface ScreenItem {
  label: string;
  description: string;
  host: string;
  logo: string;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

/** A canvas-backed texture redrawn whenever the active item changes. */
export function useScreen(
  width: number,
  height: number,
  items: ScreenItem[],
  read: () => number,
  draw: (ctx: CanvasRenderingContext2D, item: ScreenItem, logo: HTMLImageElement | undefined, index: number) => void,
): CanvasTexture {
  const canvas = useMemo(() => {
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    return c;
  }, [width, height]);
  const texture = useMemo(() => {
    const t = new CanvasTexture(canvas);
    t.colorSpace = SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  }, [canvas]);
  const logos = useRef<HTMLImageElement[]>([]);
  const shown = useRef(-1);

  useEffect(() => {
    let alive = true;
    void Promise.all(items.map((item) => loadImage(item.logo).catch(() => undefined))).then((images) => {
      if (!alive) return;
      logos.current = images.filter(Boolean) as HTMLImageElement[];
      shown.current = -1;
    });
    return () => {
      alive = false;
    };
  }, [items]);

  useFrame(() => {
    const index = Math.min(items.length - 1, Math.max(0, read()));
    if (index === shown.current || logos.current.length === 0) return;
    shown.current = index;
    const ctx = canvas.getContext("2d");
    const item = items[index];
    if (!ctx || !item) return;
    draw(ctx, item, logos.current[index], index);
    texture.needsUpdate = true;
  });
  return texture;
}

export function drawMac(ctx: CanvasRenderingContext2D, item: ScreenItem, logo: HTMLImageElement | undefined) {
  const { width: w, height: h } = ctx.canvas;
  const sky = ctx.createLinearGradient(0, 0, w, h);
  sky.addColorStop(0, "#2b3a67");
  sky.addColorStop(0.55, "#7a5ea8");
  sky.addColorStop(1, "#f2a37b");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h);
  // Menu bar
  ctx.fillStyle = "rgb(255 255 255 / 22%)";
  ctx.fillRect(0, 0, w, 28);
  ctx.fillStyle = "#fff";
  ctx.font = "600 16px system-ui, sans-serif";
  ctx.fillText(item.label, 44, 20);
  ctx.beginPath();
  ctx.arc(22, 14, 7, 0, Math.PI * 2);
  ctx.fill();
  // App window
  const ww = w * 0.62;
  const wh = h * 0.66;
  const wx = (w - ww) / 2;
  const wy = h * 0.17;
  ctx.shadowColor = "rgb(0 0 0 / 35%)";
  ctx.shadowBlur = 40;
  ctx.shadowOffsetY = 14;
  ctx.fillStyle = "#f7f5f2";
  roundRect(ctx, wx, wy, ww, wh, 22);
  ctx.fill();
  ctx.shadowColor = "transparent";
  for (const [i, c] of ["#ff5f57", "#febc2e", "#28c840"].entries()) {
    ctx.fillStyle = c;
    ctx.beginPath();
    ctx.arc(wx + 26 + i * 22, wy + 24, 7, 0, Math.PI * 2);
    ctx.fill();
  }
  const icon = wh * 0.42;
  if (logo) {
    ctx.save();
    roundRect(ctx, wx + 48, wy + wh * 0.22, icon, icon, icon * 0.22);
    ctx.clip();
    ctx.drawImage(logo, wx + 48, wy + wh * 0.22, icon, icon);
    ctx.restore();
  }
  const tx = wx + 48 + icon + 36;
  ctx.fillStyle = "#1c1b29";
  ctx.font = "800 54px system-ui, sans-serif";
  ctx.fillText(item.label, tx, wy + wh * 0.36);
  ctx.fillStyle = "#5d5a70";
  ctx.font = "400 24px system-ui, sans-serif";
  wrap(ctx, item.description, tx, wy + wh * 0.36 + 44, ww - (tx - wx) - 36, 32);
  ctx.fillStyle = "#3d6ff0";
  ctx.font = "600 22px system-ui, sans-serif";
  ctx.fillText(item.host, tx, wy + wh * 0.84);
  // Dock
  ctx.fillStyle = "rgb(255 255 255 / 28%)";
  roundRect(ctx, w * 0.3, h - 62, w * 0.4, 50, 16);
  ctx.fill();
}

export function drawPhone(ctx: CanvasRenderingContext2D, item: ScreenItem, logo: HTMLImageElement | undefined) {
  const { width: w, height: h } = ctx.canvas;
  const bg = ctx.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, "#1f2b52");
  bg.addColorStop(1, "#3a2a5c");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#fff";
  ctx.font = "600 28px system-ui, sans-serif";
  ctx.fillText("9:41", 48, 64);
  ctx.fillStyle = "#000";
  roundRect(ctx, w / 2 - 70, 26, 140, 40, 20);
  ctx.fill();
  const icon = w * 0.5;
  if (logo) {
    ctx.save();
    roundRect(ctx, (w - icon) / 2, h * 0.2, icon, icon, icon * 0.22);
    ctx.clip();
    ctx.drawImage(logo, (w - icon) / 2, h * 0.2, icon, icon);
    ctx.restore();
  }
  ctx.textAlign = "center";
  ctx.fillStyle = "#fff";
  ctx.font = "800 46px system-ui, sans-serif";
  ctx.fillText(item.label, w / 2, h * 0.2 + icon + 80);
  ctx.fillStyle = "rgb(255 255 255 / 72%)";
  ctx.font = "400 26px system-ui, sans-serif";
  wrap(ctx, item.description, w / 2, h * 0.2 + icon + 128, w * 0.8, 36);
  ctx.textAlign = "left";
}

export function drawCard(ctx: CanvasRenderingContext2D, item: ScreenItem, logo: HTMLImageElement | undefined) {
  const { width: w, height: h } = ctx.canvas;
  ctx.fillStyle = "#fbf8f2";
  ctx.fillRect(0, 0, w, h);
  if (logo) {
    const s = w * 0.42;
    ctx.save();
    roundRect(ctx, (w - s) / 2, h * 0.1, s, s, s * 0.2);
    ctx.clip();
    ctx.drawImage(logo, (w - s) / 2, h * 0.1, s, s);
    ctx.restore();
  }
  ctx.textAlign = "center";
  ctx.fillStyle = "#1c1b29";
  ctx.font = "800 44px system-ui, sans-serif";
  ctx.fillText(item.label, w / 2, h * 0.72);
  ctx.fillStyle = "#3d6ff0";
  ctx.font = "600 26px system-ui, sans-serif";
  ctx.fillText(item.host, w / 2, h * 0.84);
  ctx.textAlign = "left";
}

function wrap(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, max: number, line: number) {
  let row = "";
  let yy = y;
  for (const word of text.split(" ")) {
    const test = row ? `${row} ${word}` : word;
    if (ctx.measureText(test).width > max && row) {
      ctx.fillText(row, x, yy);
      row = word;
      yy += line;
    } else {
      row = test;
    }
  }
  if (row) ctx.fillText(row, x, yy);
}
