import { pass } from "three/tsl";
import * as THREE from "three/webgpu";
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import type { MiniApp } from "../apps.ts";
import { type DayPart, type Layout, layoutFor, saigonClock } from "../layout.ts";
import { nextScale, pixelRatioFor, type Tier } from "../tier.ts";
import { createDirector, type Director } from "./director.ts";
import { createDisplay, createIphone, createWatch, deviceMaterials, type Screen } from "./devices.ts";
import { buildEnvironment } from "./environment.ts";
import { GpuLostError, type LossyDevice, lostWithin, settleQuestionsOnLoss } from "./gpu-loss.ts";
import { drawWarm, loadTexture, uploadStaggered } from "./loading.ts";
import { beadBlastMaps, createMacMini } from "./mac-mini.ts";
import type { Physics } from "./physics.ts";
import { createRoom, LIGHT } from "./room.ts";
import { displayIdle, phoneIdle, setDockIcons, setScreenDensity, watchFace } from "./screens.ts";
import { blobShadow } from "./shapes.ts";
import type { SoundFx } from "./sound.ts";
import { createTile, TILE_H, type Tile, tileKit } from "./tiles.ts";
import { cableGeometry, deviceColliders, fenceSafe, glowTexture, visibleDesk, wallsFor } from "./util.ts";

/**
 * The desk: renderer (WebGPU, WebGL2 fallback), scene, lights, devices and tiles, the loop and the public API the
 * page talks to. Interaction and the dock sequence live in `director.ts`.
 */

export interface MiniOptions {
  canvas: HTMLCanvasElement;
  tier: Exclude<Tier, "none">;
  part: DayPart;
  apps: MiniApp[];
  /** App to boot first (deep link), else one is picked. */
  initial: string | null;
  /** Draw with WebGL2 instead of WebGPU (`preferWebGL` in tier.ts: Safari, iOS, touch devices). */
  webgl: boolean;
  /** Poster mode: empty desk, no physics (renders the server poster). */
  poster?: boolean;
  /** Effects (clacks, seat, boot chime); the page owns the audio. */
  sound: SoundFx;
  onBoot(slug: string | null): void;
  onHover(on: boolean): void;
  onFirstFrame(): void;
  /**
   * The desk stopped for good, during setup or later: the GPU was lost (`GpuLostError`) or a frame threw. Called at
   * most once; dispose of the controller and start again on a new canvas.
   */
  onStopped(error: unknown): void;
}

export interface MiniController {
  dock(slug: string): void;
  eject(): void;
  focus(index: number | null): void;
  share(caption: string): Promise<Blob | null>;
  /** Screen position (CSS px) of a tile, for the keyboard focus ring. */
  project(index: number): { x: number; y: number } | null;
  dispose(): void;
}

export interface Stage {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  layout: Layout;
  tiles: Tile[];
  apps: MiniApp[];
  physics: Physics | null;
  mini: ReturnType<typeof createMacMini>;
  halo: THREE.MeshBasicMaterial;
  screens: { display: Screen; iphone: Screen; watch: Screen };
  part: DayPart;
  canvas: HTMLCanvasElement;
  sound: SoundFx;
  reduced: boolean;
  /** Ask for frames for the next `seconds`. */
  wake(seconds?: number): void;
}

/** The renderer's life: `stopped` once it can draw no more, `lost` when the browser took the GPU away. */
interface Life {
  stopped: boolean;
  lost: Promise<void>;
  /** A frame threw: stop, and tell the page (as the loss, when the throw was only its first sign). */
  threw(error: unknown): void;
}

export async function createMini(o: MiniOptions): Promise<MiniController> {
  const renderer = new THREE.WebGPURenderer({ canvas: o.canvas, antialias: true, alpha: false, forceWebGL: o.webgl });
  let markLost = () => {};
  let told = false;
  const tell = (error: unknown) => {
    if (told) return;
    told = true;
    o.onStopped(error);
  };
  const life: Life = {
    stopped: false,
    lost: new Promise((r) => {
      markLost = r;
    }),
    threw(error) {
      life.stopped = true;
      // After a loss `onDeviceLost` below tells the page the reason.
      void lostWithin(life.lost).then((lost) => {
        if (!lost) tell(error);
      });
    },
  };
  // three's own handler logs the loss and turns every later render into a no-op.
  const noteLoss = renderer.onDeviceLost;
  renderer.onDeviceLost = (info) => {
    noteLoss.call(renderer, info);
    life.stopped = true;
    markLost();
    tell(new GpuLostError(info));
  };
  try {
    return await setUp(o, renderer, life);
  } catch (error) {
    life.stopped = true;
    // Give a loss that caused this the time to be told first (the page then ignores this rejection).
    await lostWithin(life.lost);
    renderer.dispose().catch(() => undefined);
    throw error;
  }
}

async function setUp(o: MiniOptions, renderer: THREE.WebGPURenderer, life: Life): Promise<MiniController> {
  const high = o.tier === "high";
  const reduced = o.tier === "reduced";
  // Physics loads in parallel with the renderer and the textures (it is the largest download). The first frame never
  // waits for it: the opening drop starts once it is ready (see `tick`).
  let physicsDone = false;
  const physicsP = (
    o.poster || reduced
      ? Promise.resolve(null)
      : import("./physics.ts")
          .then((m) => m.createPhysics())
          .catch((error: unknown) => {
            console.error(error);
            return null;
          })
  ).finally(() => {
    physicsDone = true;
  });
  // Hand the main thread back between the heavy setup steps, so loading never blocks input or the poster.
  // `?debug` exposes how long each step held the thread (`window.__miniSteps`).
  const steps: [string, number][] = [];
  let stepAt = performance.now();
  const breathe = async (label: string) => {
    steps.push([label, Math.round(performance.now() - stepAt)]);
    await new Promise<void>((r) => setTimeout(r, 0));
    if (life.stopped) throw new Error("mini: the GPU was lost during setup");
    stepAt = performance.now();
  };
  if (new URLSearchParams(location.search).has("debug")) (window as { __miniSteps?: unknown }).__miniSteps = steps;
  await renderer.init();
  const device = (renderer.backend as { device?: LossyDevice | null }).device;
  if (device) settleQuestionsOnLoss(device);
  const flipInBitmap = !(renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend;
  const load = (url: string, srgb = true) => loadTexture(url, flipInBitmap, srgb);
  const maybe = (url: string, srgb = true) => load(url, srgb).catch(() => null);
  // Size the canvas before any GPU work: a resize later waits for everything queued before it.
  const sizeRenderer = (() => {
    let applied = "";
    return (w: number, h: number, ratio: number) => {
      if (applied === `${w}x${h}@${ratio}`) return;
      applied = `${w}x${h}@${ratio}`;
      renderer.setPixelRatio(ratio);
      renderer.setSize(w, h, false);
    };
  })();
  {
    const r = o.canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width));
    const h = Math.max(1, Math.round(r.height));
    sizeRenderer(w, h, pixelRatioFor(o.tier, window.devicePixelRatio || 1, w, h));
  }
  const L = LIGHT[o.part];
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = L.exposure;
  renderer.shadowMap.enabled = high;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  const [walnut, leather, smudge, plate, env, rainNormal, rainMask, ...icons] = await Promise.all([
    load("/mini/tex/walnut.webp"),
    maybe("/mini/tex/leather.webp"),
    maybe("/mini/tex/smudge.webp", false),
    load(`/mini/tex/sky-${o.part}.webp`),
    maybe("/mini/tex/room.webp"),
    maybe("/mini/tex/rain-normal.webp", false),
    maybe("/mini/tex/rain-mask.webp", false),
    ...o.apps.map((a) => load(a.icon)),
  ]);
  // The Dock on the idle display draws the icons upright in 2D: on WebGL the icon bitmaps are flipped, so it gets its
  // own upright copies.
  const dockIcons = flipInBitmap
    ? await Promise.all(
        icons.map((t) => createImageBitmap((t as THREE.Texture).image as ImageBitmap, { imageOrientation: "flipY" })),
      )
    : icons.map((t) => (t as THREE.Texture).image as ImageBitmap);
  await breathe("textures");
  // Uploaded now, before the environment queues its GPU work (an upload behind that work waits for it). WebGL fixes
  // the sampler at upload, so the tiling textures get the wrap `room.ts` gives them first.
  for (const t of [walnut, leather, smudge, rainNormal, rainMask]) if (t) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  await uploadStaggered(renderer, [walnut, leather, smudge, plate, env, rainNormal, rainMask, ...icons]);
  await breathe("upload");

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x050608);
  scene.environment = await buildEnvironment(renderer, env, plate, o.part);
  scene.environmentIntensity = L.env;
  await breathe("environment");

  const room = createRoom({ walnut, leather, smudge, plate, rainNormal, rainMask }, o.part, high);
  scene.add(room.group);
  // The lamp's shadow map is redrawn only on frames where something moved (see `tick`), not on idle or
  // parallax-only frames.
  room.lamp.shadow.autoUpdate = false;
  room.lamp.shadow.needsUpdate = true;
  if (new URLSearchParams(location.search).has("envbg")) {
    scene.background = scene.environment;
    room.group.visible = false;
  }

  await breathe("room");
  const bead = beadBlastMaps();
  await breathe("bead");
  for (const t of [bead.normal, bead.roughness]) t.repeat.set(4, 4);
  const mats = deviceMaterials(bead, renderer.getMaxAnisotropy());
  const mini = createMacMini(bead);
  await breathe("mac-mini");
  const display = createDisplay(mats);
  const iphone = createIphone(mats);
  const watch = createWatch(mats);
  scene.add(mini.group, display.group, iphone.group, watch.group);
  const glow = glowTexture();
  const halo = new THREE.MeshBasicMaterial({
    color: 0xf4f7ff,
    alphaMap: glow,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const haloMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.36, 0.36), halo);
  haloMesh.rotation.x = -Math.PI / 2;
  haloMesh.renderOrder = 2;
  scene.add(haloMesh);
  const cable = new THREE.Mesh(
    new THREE.BufferGeometry(),
    new THREE.MeshPhysicalMaterial({ color: 0x0d0d0f, roughness: 0.42, clearcoat: 0.4 }),
  );
  cable.castShadow = true;
  scene.add(cable);
  // Blob shadows under the devices ground them on every tier (the shadow map only exists on high).
  const blob = blobShadow(0.3);
  const deviceShadow = (w: number, d: number, opacity: number) => {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(w, d),
      new THREE.MeshBasicMaterial({ color: 0, alphaMap: blob, transparent: true, opacity, depthWrite: false }),
    );
    m.rotation.x = -Math.PI / 2;
    m.position.y = 0.0032;
    scene.add(m);
    return m;
  };
  const miniShadow = deviceShadow(0.24, 0.24, 0.85);
  await breathe("devices");

  const kit = tileKit(high, { ...bead, smudge }, blob);
  const tiles = o.poster ? [] : o.apps.map((a, i) => createTile(kit, icons[i] as THREE.Texture, a.slug));
  for (const t of tiles) scene.add(t.group, t.shadow);

  const camera = new THREE.PerspectiveCamera(30, 1, 0.02, 20);
  const pipeline = high ? new THREE.RenderPipeline(renderer) : null;
  if (pipeline) {
    const scenePass = pass(scene, camera);
    const color = scenePass.getTextureNode("output");
    // Threshold well above 1: only the HDR LED and the dock flare bloom, never specular glints on metal or glass.
    pipeline.outputNode = color.add(bloom(color, 0.32, 0.4, 1.6));
  }

  const now = Date.now();
  const clock = saigonClock(now);
  const date = new Intl.DateTimeFormat("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "Asia/Ho_Chi_Minh",
  }).format(now);
  await breathe("tiles");
  setDockIcons(dockIcons);
  // Screen canvases at 2x their layout; the low tier (phones, where the screens are small) at 1.5x to save memory.
  setScreenDensity(o.tier === "low" ? 1.5 : 2);
  display.screen.show(displayIdle(o.part, clock), true);
  iphone.screen.show(phoneIdle(clock, date), true);
  watch.screen.show(watchFace(clock, null), true);

  await breathe("screens");
  let awakeUntil = 0;
  const sound = o.sound;
  const stage: Stage = {
    scene,
    camera,
    layout: layoutFor(1, 1),
    tiles,
    apps: o.apps,
    physics: null,
    mini,
    halo,
    screens: { display: display.screen, iphone: iphone.screen, watch: watch.screen },
    part: o.part,
    canvas: o.canvas,
    sound,
    reduced,
    wake(seconds = 1.5) {
      awakeUntil = Math.max(awakeUntil, performance.now() + seconds * 1000);
    },
  };

  const envScene = new URLSearchParams(location.search).has("envscene")
    ? (globalThis as { __envScene?: THREE.Scene }).__envScene
    : null;
  const render = () => {
    if (envScene) return renderer.render(envScene, camera);
    if (pipeline) pipeline.render();
    else renderer.render(scene, camera);
  };

  let width = 0;
  let height = 0;
  /** Dynamic resolution factor (see `tick`): fewer pixels when frames take longer than 20 ms. */
  let scale = 1;
  const base = { pos: new THREE.Vector3(), target: new THREE.Vector3() };
  function applyLayout() {
    const rect = o.canvas.getBoundingClientRect();
    width = Math.max(1, Math.round(rect.width));
    height = Math.max(1, Math.round(rect.height));
    sizeRenderer(width, height, pixelRatioFor(o.tier, window.devicePixelRatio || 1, width, height, scale));
    const l = layoutFor(width, height);
    const turned = l.portrait !== stage.layout.portrait;
    stage.layout = l;
    camera.aspect = width / height;
    camera.fov = l.camera.fov;
    base.pos.set(...l.camera.position);
    base.target.set(...l.camera.target);
    // QA look-dev hook: `?cam=px,py,pz,tx,ty,tz[,fov]` frames a close-up.
    const cam = new URLSearchParams(location.search).get("cam")?.split(",").map(Number);
    if (cam && cam.length >= 6 && cam.every(Number.isFinite)) {
      base.pos.set(cam[0] as number, cam[1] as number, cam[2] as number);
      base.target.set(cam[3] as number, cam[4] as number, cam[5] as number);
      if (cam[6]) camera.fov = cam[6];
    }
    camera.position.copy(base.pos);
    camera.lookAt(base.target);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    mini.group.position.set(l.mini.x, 0, l.mini.z);
    mini.group.rotation.y = l.mini.yaw;
    miniShadow.position.set(l.mini.x, 0.0032, l.mini.z);
    haloMesh.position.set(l.mini.x, 0.0035, l.mini.z);
    display.group.position.set(l.display.x, 0, l.display.z);
    display.group.scale.setScalar(l.displayScale);
    iphone.group.position.set(l.iphone.x, 0, l.iphone.z);
    iphone.group.rotation.y = l.iphone.yaw;
    watch.group.position.set(l.watch.x, 0, l.watch.z);
    watch.group.rotation.y = l.watch.yaw;
    room.lamp.position.set(...l.lamp);
    const mat = scene.getObjectByName("mat");
    mat?.position.set(l.portrait ? 0 : -0.07, 0, l.portrait ? -0.01 : 0.14);
    cable.geometry.dispose();
    cable.geometry = cableGeometry(l);
    stage.physics?.setStatics(statics());
    dir?.relayout(turned);
    room.lamp.shadow.needsUpdate = true;
    stage.wake(1);
  }

  // The walls fence the tile-safe desk plus the Mac mini: on portrait phones the mini stands in front of the safe
  // area (above the card), and a fence through it blocked every drag onto it and trapped popped tiles under the card.
  const statics = () => [
    ...deviceColliders(stage.layout),
    ...wallsFor(visibleDesk(camera, fenceSafe(camera, stage.layout))),
  ];

  let dir: Director | null = null;
  applyLayout();
  // Compile every pipeline, then draw the warm-up frame with the tiles on the desk while the canvas is still fully
  // transparent: the output pass, the tiles' shadow pipelines and mipmaps happen here, not during the drop. Neither
  // step links a shader on the main thread (`drawWarm`).
  await renderer.compileAsync(scene, camera).catch(() => undefined);
  await breathe("compile");
  tiles.forEach((t, i) => {
    t.group.position.set(
      stage.layout.mini.x + ((i % 4) - 1.5) * 0.09,
      TILE_H / 2,
      stage.layout.mini.z + 0.12 + (i >> 2) * 0.09,
    );
  });
  await drawWarm(renderer, () => {
    room.lamp.shadow.needsUpdate = true;
    render();
  });
  room.lamp.shadow.needsUpdate = true;
  await breathe("warm");
  const director = createDirector(stage, o);
  dir = director;
  void physicsP.then((p) => {
    if (!p) return;
    stage.physics = p;
    p.setStatics(statics());
  });
  const ro = new ResizeObserver(() => applyLayout());
  ro.observe(o.canvas);

  // Pointer parallax (fine pointers only): the camera drifts a centimetre towards the cursor.
  const par = new THREE.Vector2();
  const parTarget = new THREE.Vector2();
  const fine = matchMedia("(pointer: fine)").matches && !reduced;
  const onMove = (e: PointerEvent) => {
    // Hold the camera still while a button is down: a drifting camera would drift the held tile with it.
    if (!fine || e.buttons) return;
    parTarget.set((e.clientX / window.innerWidth) * 2 - 1, (e.clientY / window.innerHeight) * 2 - 1);
    stage.wake(1.2);
  };
  window.addEventListener("pointermove", onMove, { passive: true });

  let raf = 0;
  let last = performance.now();
  let frame = 0;
  /** Gaps between consecutive drawn frames (ms), for dynamic resolution; `drewLast` = the previous frame drew. */
  const gaps: number[] = [];
  let drewLast = false;
  let first = true;
  // The opening: the first frame (an empty desk, the same frame as the poster) fades in over the poster, and only
  // then, with physics ready, do the tiles drop. Timed on the clock, so it plays the same on every load.
  const fadeMs = (parseFloat(getComputedStyle(o.canvas).transitionDuration) || 0) * 1000;
  let beginAt = Infinity;
  let begun = false;
  // Visible = at least 40% of the desk on screen; while the page scrolls the desk freezes unless something is moving,
  // so the GPU stays free for the compositor and scrolling stays smooth.
  let visible = true;
  const io = new IntersectionObserver(
    ([e]) => {
      visible = !!e && e.intersectionRatio >= 0.4;
      if (visible) stage.wake(0.5);
    },
    { threshold: [0, 0.4] },
  );
  io.observe(o.canvas);
  let scrollingUntil = 0;
  const onScroll = () => {
    scrollingUntil = performance.now() + 180;
  };
  window.addEventListener("scroll", onScroll, { passive: true });

  const debug = new URLSearchParams(location.search).has("debug");
  const tick = () => {
    if (life.stopped) return;
    raf = requestAnimationFrame(tick);
    const t = performance.now();
    const gap = t - last;
    // Wall-clock time (a slow frame is caught up by physics, so the drop never slows down).
    const dt = Math.min(0.1, gap / 1000);
    last = t;
    frame++;
    const drew = drewLast;
    drewLast = false;
    if (!visible || document.hidden) return;
    if (!begun && t >= beginAt && physicsDone) {
      begun = true;
      director.begin(t);
      if (debug) (window as { __miniDrop?: number }).__miniDrop = t;
    }
    const busy = director.update(dt, t);
    let moving = busy;
    for (const s of Object.values(stage.screens)) moving = s.update(dt) || moving;
    par.lerp(parTarget, 1 - Math.exp(-dt * 4));
    camera.position.copy(base.pos).add(new THREE.Vector3(par.x * 0.018, -par.y * 0.01, 0));
    camera.lookAt(base.target);
    // On demand: full rate while anything moves, a slow breath for the LED when idle.
    if (!busy && t < scrollingUntil) {
      gaps.length = 0;
      return;
    }
    const awake = moving || first || t < awakeUntil;
    if (!awake && frame % (high ? 6 : 10) !== 0) return;
    if (busy) room.lamp.shadow.needsUpdate = true;
    try {
      render();
    } catch (error) {
      cancelAnimationFrame(raf);
      life.threw(error);
      return;
    }
    drewLast = true;
    // Dynamic resolution: while frames draw back to back (an animation, not the idle breath), a median gap above
    // 20 ms means the GPU cannot keep up at this size, so drop the pixel ratio a step. The median ignores one-off
    // hitches (a shader compile, a texture upload); scrolling frames are left out (the compositor shares the GPU).
    if (drew && begun && gap < 250 && t >= scrollingUntil) {
      gaps.push(gap);
      if (gaps.length >= 40) {
        const median = gaps.sort((a, b) => a - b)[gaps.length >> 1] as number;
        gaps.length = 0;
        const next = nextScale(scale, median);
        if (next !== scale) {
          scale = next;
          applyLayout();
          if (debug) console.info(`mini: resolution scale ${scale} (median frame ${median.toFixed(1)} ms)`);
        }
      }
    }
    if (first) {
      first = false;
      o.onFirstFrame();
      // Two frames for React to flip `data-live` and the browser to start the fade, then the fade itself.
      beginAt = t + 34 + fadeMs;
    }
  };
  raf = requestAnimationFrame(tick);

  return {
    dock: (slug) => director.dock(slug),
    eject: () => director.eject(),
    focus: (i) => director.focus(i),
    project(i) {
      const p = director.tilePosition(i);
      if (!p) return null;
      const v = p.clone().project(camera);
      return { x: ((v.x + 1) / 2) * width, y: ((1 - v.y) / 2) * height };
    },
    async share(caption) {
      if (life.stopped) return null;
      render();
      const src = o.canvas;
      const w = 1600;
      const h = Math.round((w * src.height) / src.width);
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h + 120;
      const ctx = c.getContext("2d") as CanvasRenderingContext2D;
      ctx.drawImage(src, 0, 0, w, h);
      ctx.fillStyle = "#0b0c0e";
      ctx.fillRect(0, h, w, 120);
      ctx.fillStyle = "#f4f7ff";
      ctx.font = `500 34px -apple-system, "SF Pro Display", "Helvetica Neue", Arial, sans-serif`;
      ctx.textBaseline = "middle";
      ctx.fillText(caption, 48, h + 50);
      ctx.fillStyle = "rgba(244,247,255,0.55)";
      ctx.font = `400 24px -apple-system, "SF Pro Text", "Helvetica Neue", Arial, sans-serif`;
      ctx.fillText("www.khanhduy.com", 48, h + 90);
      return new Promise((r) => c.toBlob(r, "image/jpeg", 0.9));
    },
    dispose() {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("scroll", onScroll);
      director.dispose();
      renderer.dispose().catch(() => undefined);
    },
  };
}
