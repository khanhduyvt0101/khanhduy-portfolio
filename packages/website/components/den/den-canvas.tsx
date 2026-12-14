import { type ReactNode, useEffect, useRef, useState } from "react";
import type { BayLed } from "~/lib/leds.ts";

/**
 * The film renderer (`/?render...`, driven by `scripts/render-film.ts`; see `scene/film.ts`): a fixed-size canvas
 * over everything. Renders nothing on a normal visit, so three.js is only loaded for a render.
 */
export function DenRender({ leds }: { leds: BayLed[] }): ReactNode {
  const ref = useRef<HTMLCanvasElement>(null);
  const [on, setOn] = useState(false);

  useEffect(() => {
    setOn(new URLSearchParams(location.search).has("render"));
  }, []);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !on) return;
    let stop: (() => void) | undefined;
    let cancelled = false;
    void import("./scene/film.ts").then(async ({ readRenderParams, startFilm }) => {
      const params = readRenderParams(location.search);
      if (!params || cancelled) return;
      const stage = await startFilm(canvas, params, leds);
      stop = () => stage.dispose();
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [on, leds]);

  if (!on) return null;
  return <canvas aria-hidden="true" className="den-film" ref={ref} />;
}
