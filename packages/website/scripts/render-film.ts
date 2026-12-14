/**
 * Renders the film (or stills) of the home scene frame by frame through headless Chrome on the Mac's GPU (Metal via
 * ANGLE), then encodes with ffmpeg. The page is the site itself at `/?render...` (components/den/scene/film.ts): the
 * same scene code as the live page, on a deterministic clock.
 *
 *   bun scripts/render-film.ts --url http://localhost:5173/ --out <dir> [--frames 240] [--w 1920 --h 1080]
 *        [--portrait] [--spp 16] [--name film-draft-1080p] [--stills hero=0.1,push=0.27,bay=0.47,dawn=0.97]
 *        [--headed] [--keep] [--crf 22] [--review]
 *
 * Writes PNG frames to <out>/<name>-frames/, then <name>.mp4 (H.264, -g 8), <name>-av1.mp4 (SVT-AV1, -g 8) and
 * <name>-intra.mp4 (H.264 all-intra, for the currentTime fallback), and deletes the PNGs unless --keep. --review writes
 * only <name>.mp4 (H.264 at --crf) for a quick look.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const FFMPEG = process.env.FFMPEG ?? "/Users/khanhduy/.hermes/tools/ffmpeg-9.0.1-darwin-arm64/ffmpeg";

function args() {
  const a = process.argv.slice(2);
  const get = (k: string, d?: string) => {
    const i = a.indexOf(`--${k}`);
    return i >= 0 && a[i + 1] && !a[i + 1]?.startsWith("--") ? (a[i + 1] as string) : d;
  };
  const has = (k: string) => a.includes(`--${k}`);
  const portrait = has("portrait");
  return {
    url: get("url", "http://localhost:5173/") as string,
    out: get("out", "render-out") as string,
    frames: Number(get("frames", "240")),
    from: Number(get("from", "0")),
    w: Number(get("w", portrait ? "720" : "1920")),
    h: Number(get("h", portrait ? "1280" : "1080")),
    portrait,
    spp: Number(get("spp", "16")),
    name: get("name", portrait ? "film-draft-portrait" : "film-draft-1080p") as string,
    stills: get("stills"),
    headed: has("headed"),
    keep: has("keep"),
    crf: get("crf", "22") as string,
    review: has("review"),
    port: Number(get("port", "9333")),
  };
}

/** A minimal CDP session over the page's WebSocket. */
class Cdp {
  private id = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private constructor(private ws: WebSocket) {
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        method?: string;
        params?: { type?: string; args?: { value?: unknown; description?: string }[]; exceptionDetails?: unknown };
        result?: unknown;
        error?: { message: string };
      };
      if (msg.method === "Runtime.consoleAPICalled" && (msg.params?.type === "error" || msg.params?.type === "warning"))
        console.error(
          `[page ${msg.params.type}]`,
          (msg.params.args ?? [])
            .map((x) => x.value ?? x.description)
            .join(" ")
            .slice(0, 2000),
        );
      if (msg.method === "Runtime.exceptionThrown")
        console.error("[page exception]", JSON.stringify(msg.params?.exceptionDetails).slice(0, 2000));
      if (msg.id === undefined) return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    });
  }
  static connect(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => resolve(new Cdp(ws)));
      ws.addEventListener("error", () => reject(new Error(`CDP connect failed: ${url}`)));
    });
  }
  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject }));
  }
  async eval<T>(expression: string): Promise<T> {
    const r = await this.send<{
      result: { value: T };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails)
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "evaluate failed");
    return r.result.value;
  }
  close() {
    this.ws.close();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function launchChrome(o: ReturnType<typeof args>) {
  const profile = join(process.env.TMPDIR ?? "/tmp", `den-render-chrome-${o.port}`);
  const flags = [
    `--remote-debugging-port=${o.port}`,
    `--user-data-dir=${profile}`,
    "--use-angle=metal",
    "--enable-gpu",
    "--ignore-gpu-blocklist",
    "--enable-gpu-rasterization",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    `--window-size=${o.w},${o.h}`,
    ...(o.headed ? [] : ["--headless=new"]),
    "about:blank",
  ];
  const proc = spawn(CHROME, flags, { stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${o.port}/json/version`);
      if (r.ok) break;
    } catch {}
    await sleep(100);
  }
  const target = (await (await fetch(`http://127.0.0.1:${o.port}/json/new?about:blank`, { method: "PUT" })).json()) as {
    webSocketDebuggerUrl: string;
  };
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  return {
    cdp,
    stop() {
      cdp.close();
      proc.kill("SIGTERM");
      rmSync(profile, { recursive: true, force: true });
    },
  };
}

async function openRender(cdp: Cdp, o: ReturnType<typeof args>) {
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: o.w,
    height: o.h,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const q = `render&w=${o.w}&h=${o.h}&frames=${o.frames}&spp=${o.spp}${o.portrait ? "&portrait=1" : ""}&p=0`;
  await cdp.send("Page.navigate", { url: `${o.url}${o.url.includes("?") ? "&" : "?"}${q}` });
  for (let i = 0; i < 600; i++) {
    const ready = await cdp.eval<boolean>("document.documentElement.dataset.denReady === '1'").catch(() => false);
    if (ready) return cdp.eval<string>("window.__den.gpu");
    await sleep(200);
  }
  throw new Error("the render page never became ready (is the dev server up?)");
}

function writePng(path: string, dataUrl: string) {
  writeFileSync(path, Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
}

function ffmpeg(argv: string[]) {
  const r = spawnSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...argv], { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${argv.join(" ")}`);
}

function encode(dir: string, out: string, name: string, crf: string, review: boolean) {
  const input = ["-framerate", "30", "-i", join(dir, "f%04d.png")];
  const vf = ["-pix_fmt", "yuv420p", "-movflags", "+faststart"];
  ffmpeg([...input, "-c:v", "libx264", "-preset", "slow", "-g", "8", "-crf", crf, ...vf, join(out, `${name}.mp4`)]);
  if (review) return;
  ffmpeg([...input, "-c:v", "libsvtav1", "-preset", "6", "-g", "8", "-crf", "32", ...vf, join(out, `${name}-av1.mp4`)]);
  ffmpeg([
    ...input,
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-g",
    "1",
    "-crf",
    "22",
    ...vf,
    join(out, `${name}-intra.mp4`),
  ]);
}

async function main() {
  const o = args();
  mkdirSync(o.out, { recursive: true });
  const chrome = await launchChrome(o);
  try {
    const gpu = await openRender(chrome.cdp, o);
    console.log(`GPU: ${gpu}`);
    if (o.stills) {
      for (const pair of o.stills.split(",")) {
        const [name, p] = pair.split("=");
        const ms = await chrome.cdp.eval<number>(`window.__den.at(${Number(p)}, ${Number(p) * 10}, ${o.spp})`);
        writePng(join(o.out, `${name}.png`), await chrome.cdp.eval<string>("window.__den.png()"));
        console.log(`${name} (p=${p}): ${ms.toFixed(0)} ms at ${o.spp} spp`);
      }
      return;
    }
    const dir = join(o.out, `${o.name}-frames`);
    mkdirSync(dir, { recursive: true });
    const t0 = Date.now();
    let gpuMs = 0;
    for (let n = o.from; n < o.frames; n++) {
      const ms = await chrome.cdp.eval<number>(`window.__den.frame(${n})`);
      gpuMs += ms;
      writePng(join(dir, `f${String(n).padStart(4, "0")}.png`), await chrome.cdp.eval<string>("window.__den.png()"));
      if (n % 20 === 0) console.log(`frame ${n}/${o.frames}: ${ms.toFixed(0)} ms render`);
    }
    const done = o.frames - o.from;
    const wall = (Date.now() - t0) / 1000;
    console.log(
      `rendered ${done} frames in ${wall.toFixed(1)} s: ${((wall * 1000) / done).toFixed(0)} ms/frame wall, ${(gpuMs / done).toFixed(0)} ms/frame render at ${o.spp} spp`,
    );
    encode(dir, o.out, o.name, o.crf, o.review);
    if (!o.keep) rmSync(dir, { recursive: true, force: true });
    console.log(
      `wrote ${o.review ? `${o.name}.mp4` : `${o.name}.mp4, ${o.name}-av1.mp4, ${o.name}-intra.mp4`} in ${o.out}`,
    );
  } finally {
    chrome.stop();
  }
}

await main();
