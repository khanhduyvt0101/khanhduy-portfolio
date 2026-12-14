import "./mini.css";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { releasesLabel, type Status, isStale } from "~/lib/status.ts";
import { appBySlug, miniApps } from "./apps.ts";
import { type DayPart, shareCaption } from "./layout.ts";
import type { MiniController } from "./scene/engine.ts";
import { AppCard, AppList, MiniFooter } from "./sections.tsx";
import { pickTier, type Tier } from "./tier.ts";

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

const posterAlt = "Khanh Duy's desk at night in Ho Chi Minh City: a Mac mini, a display, an iPhone and an Apple Watch";

function detectTier(): Tier {
  const c = document.createElement("canvas");
  let webgl2 = false;
  try {
    webgl2 = !!c.getContext("webgl2");
  } catch {
    webgl2 = false;
  }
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
  const [focus, setFocus] = useState<number | null>(null);
  const [ring, setRing] = useState<{ x: number; y: number } | null>(null);
  const [touched, setTouched] = useState(0);
  const [shareNote, setShareNote] = useState("");
  const pending = useRef<string | null>(null);

  // Tier, then the engine (code-split: three.js, the scene and Rapier load only here).
  useEffect(() => {
    const t = detectTier();
    setTier(t);
    if (t === "none" || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const hash = location.hash.slice(1);
    let disposed = false;
    const start = () =>
      import("./scene/engine.ts")
        .then((m) =>
          m.createMini({
            canvas,
            tier: t,
            part,
            apps: miniApps,
            initial: appBySlug(hash) ? hash : null,
            poster: new URLSearchParams(location.search).has("poster"),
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
          }),
        )
        .then((c) => {
          if (disposed) return c.dispose();
          ctl.current = c;
          c.setSound(soundOn.current);
          if (pending.current) c.dock(pending.current);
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
          console.error(error);
          setTier("none");
        });
    // Let the poster and the HTML paint first.
    const idle = (window as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number })
      .requestIdleCallback;
    if (idle) idle(start, { timeout: 600 });
    else setTimeout(start, 120);
    return () => {
      disposed = true;
      ctl.current?.dispose();
      ctl.current = null;
    };
  }, [part]);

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

  // The keyboard focus ring follows the focused tile on screen.
  useEffect(() => {
    ctl.current?.focus(focus);
    if (focus === null) return setRing(null);
    let raf = 0;
    const loop = () => {
      setRing(ctl.current?.project(focus) ?? null);
      raf = requestAnimationFrame(loop);
    };
    loop();
    return () => cancelAnimationFrame(raf);
  }, [focus]);

  const toggleSound = () => {
    const next = !sound;
    setSound(next);
    soundOn.current = next;
    ctl.current?.setSound(next);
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
  const interactive = tier !== null && tier !== "none";
  const stale = isStale(status, now);
  const prompt = hover ? "Let go to boot it." : "Drop an app on the Mac mini.";

  return (
    <div className="mini" data-live={live ? "" : undefined} data-part={part} data-tier={tier ?? "pending"}>
      <section aria-label="Khanh Duy's desk" className="stage">
        <picture className="poster">
          <source media="(max-aspect-ratio: 41/50)" srcSet={`/mini/poster-${part}-p.avif`} type="image/avif" />
          <source srcSet={`/mini/poster-${part}-l.avif`} type="image/avif" />
          <source media="(max-aspect-ratio: 41/50)" srcSet={`/mini/poster-${part}-p.webp`} />
          <img alt={posterAlt} decoding="async" fetchPriority="high" src={`/mini/poster-${part}-l.webp`} />
        </picture>
        <canvas aria-hidden="true" className="canvas" ref={canvasRef} />
        <header className="hud-top">
          <p className="brand">Khanh Duy</p>
          <h1>
            Seven apps.
            <br />
            One Mac mini.
          </h1>
          <p className="sub">Indie apps for Mac, iPhone, Watch and the web, made in Ho Chi Minh City.</p>
          {status ? (
            <p className="pulse">
              <span aria-hidden="true" className={`dot dot-${stale ? "none" : "up"}`} />
              {stale
                ? "The Mac mini has been quiet for a day"
                : `Mac mini up ${status.uptimeDays} ${status.uptimeDays === 1 ? "day" : "days"} · ${releasesLabel(status)}`}
            </p>
          ) : null}
        </header>
        <nav aria-label="Desk tools" className="hud-tools">
          <a className="btn btn-glass" href="#apps">
            Skip to apps
          </a>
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
                  {a.label}: boot on the Mac mini ({i + 1})
                </button>
              ))}
            </div>
            {ring ? <span aria-hidden="true" className="ring" style={{ left: ring.x, top: ring.y }} /> : null}
            <div className="card-dock">
              <AppCard app={app} live={{ status, now }} onEject={eject} />
            </div>
            <p aria-live="polite" className="sr-only">
              {app ? `${app.label} is running on the Mac mini.` : ""}
              {shareNote}
            </p>
          </>
        ) : null}
      </section>
      <AppList
        live={{ status, now }}
        onBoot={
          interactive
            ? (slug) => {
                const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
                window.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
                boot(slug);
              }
            : undefined
        }
      />
      <MiniFooter now={now} status={status} />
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
