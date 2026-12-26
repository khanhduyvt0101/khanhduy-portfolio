import "./mini.css";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { Status } from "~/lib/status.ts";
import { captureHandled } from "~/lib/telemetry.ts";
import { appBySlug, miniApps } from "./apps.ts";
import { warmGpu } from "./gpu-warm.ts";
import { type DayPart, shareCaption } from "./layout.ts";
import type { MiniController } from "./scene/engine.ts";
import { GpuLostError } from "./scene/gpu-loss.ts";
import { createSound, type Sound } from "./scene/sound.ts";
import { AppCard, AppList, MiniFooter, SocialIcons } from "./sections.tsx";
import { pickTier, preferWebGL, type Tier } from "./tier.ts";

/**
 * "Mini": Khanh Duy's desk at night in Saigon. Seven glass-and-aluminium app tiles lie on the mat; drop one on the
 * Mac mini and that app boots on its device. The server renders the headline, the poster frame of the desk and the
 * full app list; the canvas (three.js + Rapier, lazy) fades in over the poster when the first frame is ready.
 */

export interface MiniProps {
  status: Status | null;
  now: number;
  part: DayPart;
}

/** The visitor's sound choice (a UI preference, not analytics): "off" keeps the desk quiet on later visits. */
const SOUND_KEY = "mini-sound";

const posterAlt = "Khanh Duy's desk at night in Ho Chi Minh City: a Mac mini, a display, an iPhone and an Apple Watch";

function detectTier(): Tier {
  // The API's presence, not a throwaway context: creating a context starts the GPU driver, which on a first visit held
  // the main thread for half a second. If the real context then fails, the engine falls back to the poster tier.
  const webgl2 = typeof WebGL2RenderingContext !== "undefined";
  const nav = navigator as Navigator & { deviceMemory?: number };
  return pickTier({
    search: location.search,
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
    webgl2,
    webgpu: "gpu" in navigator,
    coarse: matchMedia("(pointer: coarse)").matches,
    cores: navigator.hardwareConcurrency || 4,
    memoryGb: nav.deviceMemory,
    width: innerWidth,
    height: innerHeight,
    dpr: devicePixelRatio || 1,
  });
}

export function Mini({ status, now, part }: MiniProps): ReactNode {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const ctl = useRef<MiniController | null>(null);
  const [tier, setTier] = useState<Tier | null>(null);
  const [live, setLive] = useState(false);
  const [booted, setBooted] = useState<string | null>(null);
  const [hover, setHover] = useState(false);
  const [sound, setSound] = useState(true);
  const soundOn = useRef(true);
  const audio = useRef<Sound | null>(null);
  const [audible, setAudible] = useState(false);
  const [focus, setFocus] = useState<number | null>(null);
  const ringRef = useRef<HTMLSpanElement>(null);
  const [touched, setTouched] = useState(0);
  const [shareNote, setShareNote] = useState("");
  const pending = useRef<string | null>(null);
  /** 0 = the first start; 1 = the one restart after the GPU was lost: WebGL2 on a new canvas. */
  const [attempt, setAttempt] = useState(0);

  // Tier, then the engine (code-split: three.js, the scene and Rapier load only here).
  useEffect(() => {
    if (attempt === 0) {
      // `#apps` and other anchors keep their target; anything else (no hash, an app deep link) opens at the desk.
      const target = location.hash.slice(1);
      if (!target || !document.getElementById(target)) scrollTo(0, 0);
      try {
        if (localStorage.getItem(SOUND_KEY) === "off") {
          soundOn.current = false;
          setSound(false);
        }
      } catch {
        // Storage blocked: sound stays on by default.
      }
    }
    const t = detectTier();
    setTier(t);
    if (t === "none" || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const hash = location.hash.slice(1);
    let disposed = false;
    // A canvas that had a WebGPU context never gets a WebGL2 one, so the restart also has a new canvas (its `key`).
    const webgl =
      attempt > 0 ||
      preferWebGL({
        search: location.search,
        userAgent: navigator.userAgent,
        maxTouchPoints: navigator.maxTouchPoints || 0,
        coarse: matchMedia("(pointer: coarse)").matches,
        webgpu: "gpu" in navigator,
      });
    const stop = () => {
      cancelAnimationFrame(raf);
      disposed = true;
      ctl.current?.dispose();
      ctl.current = null;
    };
    // The GPU was lost or a frame threw: back to the poster, then one restart; a second time the poster stays.
    const onStopped = (error: unknown) => {
      if (disposed) return;
      stop();
      setLive(false);
      captureHandled(error, {
        where: "mini-gpu",
        detail: error instanceof GpuLostError ? error.detail : undefined,
        next: attempt === 0 ? "webgl2" : "poster",
      });
      if (attempt > 0) setTier("none");
      else if (!document.hidden) setAttempt(1);
      // A hidden tab may get no new context: wait for the visitor to come back.
      else document.addEventListener("visibilitychange", () => setAttempt(1), { once: true });
    };
    // The GPU driver starts in a worker while the engine downloads (see gpu-warm.ts).
    const gpu = webgl ? warmGpu() : Promise.resolve();
    const start = () =>
      Promise.all([import("./scene/engine.ts"), gpu])
        .then(([m]) =>
          m.createMini({
            canvas,
            tier: t,
            webgl,
            part,
            apps: miniApps,
            initial: appBySlug(hash) ? hash : null,
            poster: new URLSearchParams(location.search).has("poster"),
            sound: {
              clack: (force) => audio.current?.clack(force),
              seat: () => audio.current?.seat(),
              boot: () => audio.current?.boot(),
            },
            onBoot: (slug) => {
              setBooted(slug);
              setTouched((n) => n + 1);
              const url = slug ? `#${slug}` : `${location.pathname}${location.search}`;
              history.replaceState(null, "", url);
            },
            onHover: setHover,
            onFirstFrame: () => {
              setLive(true);
              (window as { __miniReady?: boolean }).__miniReady = true;
            },
            onStopped,
          }),
        )
        .then((c) => {
          if (disposed) return c.dispose();
          ctl.current = c;
          if (pending.current) c.dock(pending.current);
          pending.current = null;
          // QA hook (`?debug`): where each tile is on screen.
          if (new URLSearchParams(location.search).has("debug"))
            (window as { __miniTiles?: () => unknown }).__miniTiles = () => [
              ...miniApps.map((a, i) => ({ slug: a.slug, ...c.project(i) })),
              { slug: "mini", ...c.project(-1) },
            ];
          if (new URLSearchParams(location.search).has("debug"))
            (window as { __miniTrace?: (slug: string, ms: number) => Promise<unknown[]> }).__miniTrace = (slug, ms) =>
              new Promise((done) => {
                const i = miniApps.findIndex((a) => a.slug === slug);
                const out: unknown[] = [];
                const t0 = performance.now();
                const step = () => {
                  const t = performance.now() - t0;
                  out.push({ t: Math.round(t), ...c.project(i) });
                  if (t < ms) requestAnimationFrame(step);
                  else done(out);
                };
                step();
              });
        })
        .catch((error) => {
          if (disposed) return;
          console.error(error);
          // The restart failed too: the loss was reported, this says that the visitor is left with the poster.
          if (attempt > 0) captureHandled(error, { where: "mini-gpu-restart", next: "poster" });
          setTier("none");
        });
    // Right after the poster and the HTML have painted (not on idle: an idle callback fires at a different moment
    // on every load, which made the opening differ between a first visit and a reload).
    const raf = requestAnimationFrame(() => setTimeout(start, 0));
    return stop;
  }, [part, attempt]);

  const interactive = tier !== null && tier !== "none";

  // Audio: armed as soon as the desk is interactive; it starts on the visitor's first tap, click, touch or key.
  useEffect(() => {
    if (!interactive) return;
    const s = createSound();
    audio.current = s;
    const off = s.subscribe(setAudible);
    s.setOn(soundOn.current);
    if (new URLSearchParams(location.search).has("debug"))
      (window as { __miniAudio?: unknown }).__miniAudio = {
        state: () => s.state(),
        record: async (seconds: number) => {
          const blob = await s.record(seconds);
          const bytes = new Uint8Array(await blob.arrayBuffer());
          let bin = "";
          for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          return { type: blob.type, base64: btoa(bin) };
        },
        render: (seconds: number) => import("./scene/lofi-debug.ts").then((m) => m.renderLofiWav(seconds)),
      };
    return () => {
      off();
      s.dispose();
      audio.current = null;
    };
  }, [interactive]);

  // LofiHood docked: the music opens up a little.
  useEffect(() => {
    audio.current?.setLift(booted === "lofihood");
  }, [booted]);

  const boot = useCallback((slug: string) => {
    if (ctl.current) ctl.current.dock(slug);
    else pending.current = slug;
  }, []);

  const eject = useCallback(() => ctl.current?.eject(), []);

  // Deep links: /#wakearc boots WakeArc (also when the hash changes later).
  useEffect(() => {
    const onHash = () => {
      const slug = location.hash.slice(1);
      if (appBySlug(slug) && slug !== booted) boot(slug);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [boot, booted]);

  // Keyboard: 1-7 boot directly, Esc ejects (Tab and Enter work through the tile buttons).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      const n = Number(e.key);
      if (n >= 1 && n <= miniApps.length) {
        const app = miniApps[n - 1];
        if (app) boot(app.slug);
      } else if (e.key === "Escape") eject();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [boot, eject]);

  // The keyboard focus ring follows the focused tile on screen: written straight to the element each frame (no React
  // render per frame).
  useEffect(() => {
    ctl.current?.focus(focus);
    const el = ringRef.current;
    if (!el) return;
    if (focus === null) {
      el.hidden = true;
      return;
    }
    let raf = 0;
    const loop = () => {
      const p = ctl.current?.project(focus) ?? null;
      el.hidden = !p;
      if (p) el.style.transform = `translate(${p.x}px, ${p.y}px)`;
      raf = requestAnimationFrame(loop);
    };
    loop();
    return () => cancelAnimationFrame(raf);
  }, [focus]);

  const toggleSound = () => {
    const next = !sound;
    setSound(next);
    soundOn.current = next;
    audio.current?.setOn(next);
    try {
      if (next) localStorage.removeItem(SOUND_KEY);
      else localStorage.setItem(SOUND_KEY, "off");
    } catch {
      // Storage blocked: the choice lasts for this visit.
    }
  };

  const share = async () => {
    const label = booted ? (appBySlug(booted)?.label ?? null) : null;
    const caption = shareCaption(Date.now(), label);
    const blob = await ctl.current?.share(caption);
    if (!blob) return;
    const file = new File([blob], "khanhduy-mini.jpg", { type: "image/jpeg" });
    const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
    if (nav.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], text: caption, url: location.href }).catch(() => undefined);
      return;
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = file.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    setShareNote("Saved the frame as an image.");
    setTimeout(() => setShareNote(""), 3000);
  };

  const app = booted ? (appBySlug(booted) ?? null) : null;
  const prompt = hover ? "Let go to boot it." : "Drop an app on the Mac mini.";

  return (
    <div className="mini" data-live={live ? "" : undefined} data-part={part} data-tier={tier ?? "pending"}>
      {/* A reload starts at the desk (the opening plays in view), not at the restored scroll position. */}
      <script dangerouslySetInnerHTML={{ __html: 'history.scrollRestoration="manual"' }} />
      <section aria-label="Khanh Duy's desk" className="stage">
        <picture className="poster">
          <source media="(max-aspect-ratio: 41/50)" srcSet={`/mini/poster-${part}-p.avif`} type="image/avif" />
          <source srcSet={`/mini/poster-${part}-l.avif`} type="image/avif" />
          <source media="(max-aspect-ratio: 41/50)" srcSet={`/mini/poster-${part}-p.webp`} />
          <img alt={posterAlt} decoding="async" fetchPriority="high" src={`/mini/poster-${part}-l.webp`} />
        </picture>
        <canvas aria-hidden="true" className="canvas" key={attempt} ref={canvasRef} />
        <header className="hud-top">
          <p className="brand">Khanh Duy</p>
          <h1>Hi, I'm Duy.</h1>
          <p className="sub">An indie hacker in Ho Chi Minh City. I design, build and ship my own small, calm apps.</p>
          <SocialIcons className="hero-socials" />
        </header>
        <nav aria-label="Desk tools" className="hud-tools">
          {interactive ? (
            <>
              <button
                aria-label={sound ? "Turn sound off" : "Turn sound on"}
                aria-pressed={sound}
                className="btn btn-glass btn-icon"
                onClick={toggleSound}
                type="button"
              >
                <SpeakerIcon on={sound} />
              </button>
              <button aria-label="Share this frame" className="btn btn-glass btn-icon" onClick={share} type="button">
                <ShareIcon />
              </button>
            </>
          ) : null}
        </nav>
        {interactive && sound && !audible ? (
          <button
            aria-label="Tap anywhere for lofi & rain (starts the sound)"
            className="sound-hint"
            onClick={() => audio.current?.setOn(true)}
            type="button"
          >
            <span aria-hidden="true" className="eq">
              <i />
              <i />
              <i />
              <i />
            </span>
            Tap anywhere for lofi &amp; rain
          </button>
        ) : null}
        {interactive ? (
          <>
            <p aria-live="polite" className="prompt" data-show={live && (touched === 1 || hover) ? "" : undefined}>
              {prompt}
            </p>
            <div aria-label="App tiles" className="tile-keys" role="toolbar">
              {miniApps.map((a, i) => (
                <button
                  className="tile-key"
                  key={a.slug}
                  onBlur={() => setFocus(null)}
                  onClick={() => boot(a.slug)}
                  onFocus={() => setFocus(i)}
                  type="button"
                >
                  {a.label}: drop on the Mac mini ({i + 1})
                </button>
              ))}
            </div>
            <span aria-hidden="true" className="ring" hidden ref={ringRef} />
            <div className="card-dock">
              <AppCard app={app} live={{ status, now }} onEject={eject} />
            </div>
            <p aria-live="polite" className="sr-only">
              {app ? `${app.label} is open on the desk.` : ""}
              {shareNote}
            </p>
          </>
        ) : null}
      </section>
      <AppList live={{ status, now }} />
      <MiniFooter now={now} />
    </div>
  );
}

function SpeakerIcon({ on }: { on: boolean }): ReactNode {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height="20"
      stroke="currentColor"
      strokeWidth="1.7"
      viewBox="0 0 24 24"
      width="20"
    >
      <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" strokeLinejoin="round" />
      {on ? (
        <path d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.7 7.7 0 0 1 0 11" strokeLinecap="round" />
      ) : (
        <path d="m16 9.5 5 5m0-5-5 5" strokeLinecap="round" />
      )}
    </svg>
  );
}

function ShareIcon(): ReactNode {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height="20"
      stroke="currentColor"
      strokeWidth="1.7"
      viewBox="0 0 24 24"
      width="20"
    >
      <path d="M12 15V4m0 0L8 8m4-4 4 4" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M7 11H5.5v9h13v-9H17" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
