import type { MiniApp } from "../apps.ts";
import type { DayPart } from "../layout.ts";

/**
 * What the screens show, drawn on 2D canvases: the display's wallpaper or the app's real screenshot in full screen; the iPhone's lock screen or the app full-bleed; the Watch face. English only.
 */

const FONT = `-apple-system, "SF Pro Display", "Helvetica Neue", Helvetica, Arial, sans-serif`;

/** Device pixels per layout unit of every screen canvas. The layouts below are drawn in fixed units (display
 * 1600x900, iPhone 600x1230, Watch 340x400); the canvases are this many times larger, so text and screenshots stay
 * sharp when the camera is close or the page is on a 2x screen (the GPU's mipmaps cover smaller views). */
let density = 2;

/** Set once per tier before the first screen is drawn: 2 on the high tier, less on phones to save memory. */
export function setScreenDensity(d: number): void {
  density = d;
}

function canvas(w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = Math.round(w * density);
  c.height = Math.round(h * density);
  const ctx = c.getContext("2d") as CanvasRenderingContext2D;
  ctx.scale(density, density);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  return { c, ctx };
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

/** Source crops (fractions of the screenshot) for screenshots whose art sits inside a frame. */
const CROP: Record<string, [number, number, number, number]> = {
  cafesignal: [44 / 960, 44 / 504, 872 / 960, 416 / 504],
};
/** Art wider than 16:9 whose text runs close to its sides: fit the width and extend its flat background colour
 * (sampled at this point, fractions of the screenshot) to the top and bottom edges, instead of cropping the text. */
const BLEED: Record<string, [number, number]> = {
  cafesignal: [60 / 960, 60 / 504],
};

/** The app in full screen (macOS full-screen mode: no menu bar, no window chrome): the real screenshot fills the
 * whole display, cropped from the top like a full-screen window; the web app keeps a small BETA pill. */
export function displayApp(app: MiniApp, shot: HTMLImageElement, part: DayPart, _clock: string): HTMLCanvasElement {
  const W = 1600;
  const H = 900;
  const { c, ctx } = canvas(W, H);
  wallpaper(ctx, W, H, part);
  // Some screenshots carry a light frame around the art: crop to the art so it can fill the screen edge to edge.
  const nw = shot.naturalWidth;
  const nh = shot.naturalHeight;
  const [cx, cy, cw, ch] = CROP[app.slug] ?? [0, 0, 1, 1];
  const [sx, sy, sw, sh] = [Math.round(cx * nw), Math.round(cy * nh), Math.round(cw * nw), Math.round(ch * nh)];
  const bleed = BLEED[app.slug];
  const s = bleed ? Math.min(W / sw, H / sh) : Math.max(W / sw, H / sh);
  const iw = Math.round(sw * s);
  const ih = Math.round(sh * s);
  // One source pixel stretched over the screen: the art's own background colour, edge to edge.
  if (bleed) ctx.drawImage(shot, Math.round(bleed[0] * nw), Math.round(bleed[1] * nh), 1, 1, 0, 0, W, H);
  ctx.drawImage(shot, sx, sy, sw, sh, Math.round((W - iw) / 2), bleed ? Math.round((H - ih) / 2) : 0, iw, ih);
  if (app.boot === "browser") {
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.35)";
    ctx.shadowBlur = 16;
    rounded(ctx, W - 116, 24, 84, 34, 17);
    ctx.fillStyle = app.tint;
    ctx.fill();
    ctx.restore();
    ctx.fillStyle = "#14070d";
    ctx.font = `700 16px ${FONT}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("BETA", W - 74, 41);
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
