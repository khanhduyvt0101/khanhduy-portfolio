import type { MiniApp } from "../apps.ts";
import type { DayPart } from "../layout.ts";

/**
 * What the screens show, drawn on 2D canvases: the display's wallpaper, a Mac window or a browser frame around the
 * app's real screenshot; the iPhone's lock screen or the app full-bleed; the Watch face. English only.
 */

const FONT = `-apple-system, "SF Pro Display", "Helvetica Neue", Helvetica, Arial, sans-serif`;

function canvas(w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return { c, ctx: c.getContext("2d") as CanvasRenderingContext2D };
}

const WALL: Record<DayPart, [string, string, string]> = {
  night: ["#05070d", "#141a33", "#3a1f3a"],
  dawn: ["#1b2440", "#5d6b9a", "#e0a98f"],
  day: ["#0d2a4a", "#2f6aa3", "#8fc3e6"],
  dusk: ["#130d26", "#4a2260", "#d0634a"],
};

/** A calm macOS-style wallpaper: a deep gradient with two soft light blooms. */
function wallpaper(ctx: CanvasRenderingContext2D, w: number, h: number, part: DayPart) {
  const [a, b, c] = WALL[part];
  const g = ctx.createLinearGradient(0, 0, w * 0.3, h);
  g.addColorStop(0, a);
  g.addColorStop(0.55, b);
  g.addColorStop(1, c);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  for (const [x, y, r, col] of [
    [0.78, 0.82, 0.55, "rgba(255,178,90,0.28)"],
    [0.18, 0.2, 0.45, "rgba(30,111,120,0.35)"],
  ] as const) {
    const rg = ctx.createRadialGradient(x * w, y * h, 0, x * w, y * h, r * w);
    rg.addColorStop(0, col);
    rg.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = rg;
    ctx.fillRect(0, 0, w, h);
  }
}

function menuBar(ctx: CanvasRenderingContext2D, w: number, label: string, clock: string) {
  ctx.fillStyle = "rgba(10,12,18,0.42)";
  ctx.fillRect(0, 0, w, 30);
  ctx.fillStyle = "rgba(255,255,255,0.92)";
  ctx.font = `600 15px ${FONT}`;
  ctx.textBaseline = "middle";
  ctx.fillText(label, 26, 15);
  ctx.font = `500 15px ${FONT}`;
  ctx.textAlign = "right";
  ctx.fillText(clock, w - 24, 15);
  ctx.textAlign = "left";
}

let dockIcons: CanvasImageSource[] = [];

/** The app icons the idle desktop shows in its Dock (set once the icon textures have loaded). */
export function setDockIcons(icons: CanvasImageSource[]): void {
  dockIcons = icons;
}

/** The idle desktop: the wallpaper, a large quiet clock, one hint line and a Dock with the seven apps; the app that
 * is running on another device keeps its dot under its icon. */
export function displayIdle(part: DayPart, clock: string, running = -1): HTMLCanvasElement {
  const W = 1600;
  const { c, ctx } = canvas(W, 900);
  wallpaper(ctx, W, 900, part);
  menuBar(ctx, W, "Finder", clock);
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "rgba(255,255,255,0.86)";
  ctx.font = `200 168px ${FONT}`;
  ctx.fillText(clock, W / 2, 390);
  ctx.fillStyle = "rgba(255,255,255,0.5)";
  ctx.font = `400 34px ${FONT}`;
  ctx.fillText("Drop an app on the Mac mini", W / 2, 462);
  const n = dockIcons.length;
  if (n) {
    const size = 92;
    const gap = 20;
    const w = n * size + (n - 1) * gap + 44;
    const x0 = (W - w) / 2;
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.4)";
    ctx.shadowBlur = 40;
    rounded(ctx, x0, 742, w, 128, 34);
    ctx.fillStyle = "rgba(255,255,255,0.16)";
    ctx.fill();
    ctx.restore();
    rounded(ctx, x0, 742, w, 128, 34);
    ctx.strokeStyle = "rgba(255,255,255,0.22)";
    ctx.lineWidth = 2;
    ctx.stroke();
    dockIcons.forEach((img, i) => {
      const x = x0 + 22 + i * (size + gap);
      ctx.save();
      rounded(ctx, x, 758, size, size, 22);
      ctx.clip();
      ctx.drawImage(img, x, 758, size, size);
      ctx.restore();
      if (i === running) {
        ctx.beginPath();
        ctx.arc(x + size / 2, 862, 4, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(255,255,255,0.9)";
        ctx.fill();
      }
    });
  }
  return c;
}

function rounded(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

/** A Mac window (or a browser window for web apps) holding the screenshot, centred on the wallpaper. */
export function displayApp(app: MiniApp, shot: HTMLImageElement, part: DayPart, clock: string): HTMLCanvasElement {
  const W = 1600;
  const H = 900;
  const { c, ctx } = canvas(W, H);
  wallpaper(ctx, W, H, part);
  menuBar(ctx, W, app.label, clock);
  const browser = app.boot === "browser";
  const bar = browser ? 74 : 40;
  const maxW = 1280;
  const maxH = 760 - bar;
  const s = Math.min(maxW / shot.naturalWidth, maxH / shot.naturalHeight);
  const iw = Math.round(shot.naturalWidth * s);
  const ih = Math.round(shot.naturalHeight * s);
  const x = (W - iw) / 2;
  const y = 30 + (H - 30 - ih - bar) / 2;
  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.55)";
  ctx.shadowBlur = 60;
  ctx.shadowOffsetY = 24;
  rounded(ctx, x, y, iw, ih + bar, 14);
  ctx.fillStyle = "#1c1d22";
  ctx.fill();
  ctx.restore();
  ctx.save();
  rounded(ctx, x, y, iw, ih + bar, 14);
  ctx.clip();
  ctx.fillStyle = browser ? "#2a2b31" : "#26272c";
  ctx.fillRect(x, y, iw, bar);
  ctx.drawImage(shot, x, y + bar, iw, ih);
  ctx.restore();
  for (const [i, col] of ["#ff5f57", "#febc2e", "#28c840"].entries()) {
    ctx.beginPath();
    ctx.arc(x + 22 + i * 22, y + 20, 7, 0, Math.PI * 2);
    ctx.fillStyle = col;
    ctx.fill();
  }
  ctx.textBaseline = "middle";
  if (browser) {
    rounded(ctx, x + iw * 0.22, y + 40, iw * 0.56, 26, 13);
    ctx.fillStyle = "#3a3b42";
    ctx.fill();
    ctx.fillStyle = "rgba(255,255,255,0.85)";
    ctx.font = `500 15px ${FONT}`;
    ctx.textAlign = "center";
    ctx.fillText(app.host, x + iw / 2, y + 53);
    ctx.textAlign = "left";
    rounded(ctx, x + iw * 0.78 + 12, y + 41, 52, 24, 12);
    ctx.fillStyle = app.tint;
    ctx.fill();
    ctx.fillStyle = "#14070d";
    ctx.font = `700 13px ${FONT}`;
    ctx.fillText("BETA", x + iw * 0.78 + 21, y + 53);
  } else {
    ctx.fillStyle = "rgba(255,255,255,0.7)";
    ctx.font = `600 15px ${FONT}`;
    ctx.textAlign = "center";
    ctx.fillText(app.label, x + iw / 2, y + 20);
    ctx.textAlign = "left";
  }
  return c;
}

export function phoneIdle(clock: string, date: string): HTMLCanvasElement {
  const { c, ctx } = canvas(600, 1230);
  const g = ctx.createLinearGradient(0, 0, 0, 1230);
  g.addColorStop(0, "#0a0d18");
  g.addColorStop(1, "#1a1230");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 600, 1230);
  ctx.fillStyle = "rgba(255,255,255,0.88)";
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.font = `500 30px ${FONT}`;
  ctx.fillText(date, 300, 205);
  ctx.font = `200 168px ${FONT}`;
  ctx.fillText(clock, 300, 365);
  return c;
}

export function phoneApp(shot: HTMLImageElement): HTMLCanvasElement {
  const { c, ctx } = canvas(600, 1230);
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, 600, 1230);
  const s = Math.max(600 / shot.naturalWidth, 1230 / shot.naturalHeight);
  const w = shot.naturalWidth * s;
  const h = shot.naturalHeight * s;
  ctx.drawImage(shot, (600 - w) / 2, (1230 - h) / 2, w, h);
  return c;
}

/** The Watch: the time when idle; WakeArc draws its arc around the time. */
export function watchFace(clock: string, tint: string | null): HTMLCanvasElement {
  const { c, ctx } = canvas(340, 400);
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, 340, 400);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  if (tint) {
    ctx.lineCap = "round";
    ctx.lineWidth = 20;
    ctx.strokeStyle = "rgba(255,255,255,0.12)";
    ctx.beginPath();
    ctx.arc(170, 205, 128, Math.PI * 0.75, Math.PI * 2.25);
    ctx.stroke();
    ctx.strokeStyle = tint;
    ctx.beginPath();
    ctx.arc(170, 205, 128, Math.PI * 0.75, Math.PI * 1.85);
    ctx.stroke();
    ctx.fillStyle = tint;
    ctx.font = `600 26px ${FONT}`;
    ctx.fillText("WakeArc", 170, 160);
  }
  ctx.fillStyle = "#fff";
  ctx.font = `500 76px ${FONT}`;
  ctx.fillText(clock, 170, tint ? 222 : 200);
  return c;
}
