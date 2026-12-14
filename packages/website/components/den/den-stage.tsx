import { type ReactNode, useEffect, useRef, useState } from "react";
import type { BayLed } from "~/lib/leds.ts";
import { detectTier, type Tier } from "~/lib/tier.ts";
import type { FilmPlayer } from "./film-player/player.ts";
import { STILL_POINTS, stillUrl } from "./film-player/stills.ts";
import { type Cut, posterUrl } from "./film-player/urls.ts";
import { liveOpacity } from "./scene/timeline.ts";

/**
 * The fixed layer behind the page copy. Server render: the AVIF poster (frame 0, the LCP image; portrait or
 * landscape by media query). After hydration the tier decides the rest:
 *   high  film canvas (scrubbed), the live WebGL corridor for FILM_END..EXIT_START (crossfaded inside the white-out),
 *         Lenis smooth scroll at lerp 0.09
 *   low   film canvas for the whole journey, no WebGL
 *   still nine graded stills crossfaded by section (IntersectionObserver), no scrubbing
 * The film loads when the browser is idle after the poster has painted. One requestAnimationFrame loop does all the
 * per-frame work; React never re-renders while scrolling. QA: `?film=av1|h264|video` pins the file / the fallback.
 */
/** Same rule as the poster's media query: portrait when the viewport is taller than wide. */
const cutNow = (): Cut => (matchMedia("(orientation: portrait)").matches ? "portrait" : "landscape");

const idle = (fn: () => void) => {
  if ("requestIdleCallback" in window) {
    const id = requestIdleCallback(fn, { timeout: 2500 });
    return () => cancelIdleCallback(id);
  }
  const id = setTimeout(fn, 300);
  return () => clearTimeout(id);
};

function Picture({ cut, className }: { cut: (c: Cut) => string; className: string }) {
  return (
    <picture>
      <source media="(orientation: portrait)" srcSet={cut("portrait")} type="image/avif" />
      <img alt="" className={className} decoding="async" height={1080} src={cut("landscape")} width={1920} />
    </picture>
  );
}

export function DenStage({
  leds,
  hrefs,
  tier,
  onTier,
}: {
  leds: BayLed[];
  hrefs: readonly string[];
  tier: Tier | null;
  onTier: (tier: Tier) => void;
}): ReactNode {
  const poster = useRef<HTMLImageElement>(null);
  const film = useRef<HTMLCanvasElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const live = useRef<HTMLCanvasElement>(null);
  const stills = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState<Cut | null>(null);

  // Tier and cut, once, after hydration (`?render` is the film renderer: no stage work at all).
  useEffect(() => {
    if (new URLSearchParams(location.search).has("render")) return;
    onTier(detectTier());
    setCut(cutNow());
    const onResize = () => setCut(cutNow());
    addEventListener("resize", onResize);
    return () => removeEventListener("resize", onResize);
  }, [onTier]);

  // high / low: the scrubbed film (and on high the live corridor and Lenis).
  useEffect(() => {
    if ((tier !== "high" && tier !== "low") || !cut) return;
    const canvas = film.current;
    const vid = video.current;
    const track = document.querySelector<HTMLElement>(".den-track");
    if (!canvas || !vid || !track) return;
    const abort = new AbortController();
    let player: FilmPlayer | null = null;
    let stopLive: (() => void) | undefined;
    let lenis: { raf(time: number): void; destroy(): void } | undefined;
    let liveReady = false;
    let raf = 0;
    let shown = "";

    let max = 1;
    const measure = () => {
      max = Math.max(1, track.offsetHeight - innerHeight);
    };
    measure();
    const progress = () => Math.min(1, Math.max(0, scrollY / max));
    addEventListener("resize", measure);

    const tick = (now: number) => {
      lenis?.raf(now);
      const p = progress();
      const liveOp = liveReady ? liveOpacity(p) : 0;
      let filmUp = false;
      if (player && liveOp < 1) filmUp = player.show(p);
      const state = `${filmUp ? 1 : 0}${player?.kind}${liveOp.toFixed(3)}`;
      if (state !== shown) {
        shown = state;
        const filmEl = player?.kind === "video" ? vid : canvas;
        filmEl.style.opacity = filmUp ? "1" : "0";
        if (live.current) live.current.style.opacity = String(liveOp);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    const start = async () => {
      await poster.current?.decode().catch(() => undefined);
      if (abort.signal.aborted) return;
      const q = new URLSearchParams(location.search).get("film");
      const only = q === "video" ? "intra" : q === "av1" || q === "h264" ? q : undefined;
      const { createFilmPlayer } = await import("./film-player/player.ts");
      if (abort.signal.aborted) return;
      player = await createFilmPlayer({ canvas, video: vid, cut, signal: abort.signal, only });
      if (abort.signal.aborted) {
        player?.dispose();
        return;
      }
      document.documentElement.dataset.denFilm = player ? `${player.kind}:${player.codec}:${player.frames}` : "none";
      if (tier !== "high") return;
      const { default: Lenis } = await import("lenis");
      if (abort.signal.aborted) return;
      lenis = new Lenis({ lerp: 0.09, autoRaf: false });
      const liveCanvas = live.current;
      if (!liveCanvas) return;
      const { startLive } = await import("./scene/live.ts");
      if (abort.signal.aborted) return;
      const stop = await startLive(liveCanvas, {
        leds,
        progress,
        portrait: cut === "portrait",
        visible: () => liveOpacity(progress()) > 0,
        hrefs,
      });
      if (abort.signal.aborted) stop();
      else {
        stopLive = stop;
        liveReady = true;
      }
    };
    const cancelIdle = idle(() => void start());

    return () => {
      abort.abort();
      cancelIdle();
      cancelAnimationFrame(raf);
      removeEventListener("resize", measure);
      player?.dispose();
      stopLive?.();
      lenis?.destroy();
      canvas.style.opacity = "0";
      vid.style.opacity = "0";
    };
  }, [tier, cut, leds, hrefs]);

  // still: crossfade the still of the section nearest the middle of the screen.
  useEffect(() => {
    if (tier !== "still" || !stills.current) return;
    const imgs = [...stills.current.querySelectorAll<HTMLElement>("[data-still-img]")];
    const show = (i: number) => {
      for (const img of imgs) img.classList.toggle("is-on", img.dataset.stillImg === String(i));
    };
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) show(Number((e.target as HTMLElement).dataset.still ?? -1));
      },
      { rootMargin: "-45% 0px -45% 0px" },
    );
    const hero = document.querySelector(".den-hero");
    if (hero) {
      (hero as HTMLElement).dataset.still = "-1";
      io.observe(hero);
    }
    for (const el of document.querySelectorAll("[data-still]")) io.observe(el);
    return () => io.disconnect();
  }, [tier]);

  return (
    <div aria-hidden="true" className="den-stage">
      <picture>
        <source media="(orientation: portrait)" srcSet={posterUrl("portrait")} type="image/avif" />
        <img
          alt=""
          className="den-poster"
          decoding="sync"
          fetchPriority="high"
          height={1080}
          ref={poster}
          src={posterUrl("landscape")}
          width={1920}
        />
      </picture>
      <canvas className="den-film-canvas" ref={film} />
      <video className="den-film-video" muted playsInline preload="none" ref={video} tabIndex={-1} />
      {tier === "high" ? <canvas className="den-live" ref={live} /> : null}
      {tier === "still" ? (
        <div className="den-stills" ref={stills}>
          {STILL_POINTS.map((_, i) => (
            <div data-still-img={i} key={stillUrl("landscape", i)}>
              <Picture className="den-still" cut={(c) => stillUrl(c, i)} />
            </div>
          ))}
        </div>
      ) : null}
      <div className="den-shade" />
    </div>
  );
}
