import { type ReactNode, useEffect, useRef, useState } from "react";
import type { BayLed } from "~/lib/leds.ts";

/**
 * The WebGL layer, mounted after hydration so three.js stays off the critical path (dynamic import = its own
 * chunk). `?render...` turns the page into the film renderer (see `scene/film.ts`); otherwise the live scene follows
 * the scroll. Reduced motion gets no WebGL.
 */
export function DenCanvas({ leds }: { leds: BayLed[] }): ReactNode {
  const ref = useRef<HTMLCanvasElement>(null);
  const [mode, setMode] = useState<"off" | "live" | "film">("off");

  useEffect(() => {
    const film = new URLSearchParams(location.search).has("render");
    if (film) setMode("film");
    else if (!matchMedia("(prefers-reduced-motion: reduce)").matches) setMode("live");
  }, []);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || mode === "off") return;
    let stop: (() => void) | undefined;
    let cancelled = false;
    if (mode === "film") {
      void import("./scene/film.ts").then(async ({ readRenderParams, startFilm }) => {
        const params = readRenderParams(location.search);
        if (!params || cancelled) return;
        const stage = await startFilm(canvas, params, leds);
        stop = () => stage.dispose();
      });
    } else {
      const progress = () => {
        const max = document.documentElement.scrollHeight - innerHeight;
        return max > 0 ? scrollY / max : 0;
      };
      void import("./scene/live.ts").then(async ({ startLive }) => {
        if (cancelled) return;
        stop = await startLive(canvas, { leds, progress, portrait: innerWidth < innerHeight });
        canvas.dataset.ready = "1";
      });
    }
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [mode, leds]);

  if (mode === "off") return null;
  return <canvas aria-hidden="true" className={mode === "film" ? "den-film" : "den-canvas"} ref={ref} />;
}
