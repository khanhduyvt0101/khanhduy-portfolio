import { type ReactNode, useMemo } from "react";
import { SiteFooter } from "~/components/site-footer.tsx";
import { bayLeds, ledWord } from "~/lib/leds.ts";
import { appLinks, developerProjects, webProducts } from "~/lib/profile.ts";
import type { Status } from "~/lib/status.ts";
import { DenCanvas } from "./den-canvas.tsx";
import { bayProgress } from "./scene/timeline.ts";
import "./den.css";

/** The bay lines (spec copy, English only), by app. */
const bayLine: Record<string, { platform: string; line: string }> = {
  LofiHood: { platform: "Mac · paid", line: "Lofi that lives on your Mac." },
  CafeSignal: { platform: "Mac", line: "Know the cafe Wi-Fi before you order." },
  CampusCue: { platform: "iPhone", line: "School notices, turned into action cards." },
  SpotterFuel: { platform: "iPhone", line: "Machine taken? Get the reroute." },
  WakeArc: { platform: "iPhone + Watch", line: "Wake at the end of a cycle, not the middle." },
  MoveHalo: { platform: "iPhone + widgets", line: "Your Apple Health movement goals, always in view." },
  CommentVia: { platform: "Web · beta", line: "Instagram comment in, DM out. Invite-only." },
};

export const homeApps = [...appLinks, ...webProducts].map((app) => ({
  label: app.label,
  href: app.href,
  ...(bayLine[app.label] ?? { platform: app.platform, line: app.description }),
}));

/** Scroll track: the page is TRACK_VH tall; sections sit where the camera is at their progress. */
const TRACK_VH = 1000;
const at = (p: number) => `${(p * (TRACK_VH - 100)).toFixed(2)}vh`;

/**
 * The home page: one LED, one machine, seven rooms. All copy is server-rendered HTML (crawlable, real anchors);
 * the WebGL scene sits behind it and follows the scroll.
 */
export function DenPage({ status, now }: { status: Status | null; now: number }): ReactNode {
  const leds = useMemo(() => bayLeds(status, now), [status, now]);
  return (
    <div className="den">
      <DenCanvas leds={leds} />
      <div className="den-track" style={{ height: `${TRACK_VH}vh` }}>
        <section className="den-hero" aria-labelledby="den-title" style={{ top: 0 }}>
          <h1 id="den-title">One Mac mini. One AI agent. Seven apps.</h1>
          <p>Duy — a one-person studio in Ho Chi Minh City.</p>
          <p className="den-cue">Scroll to go inside.</p>
        </section>
        {homeApps.map((app, i) => (
          <section className="den-bay" key={app.label} style={{ top: at(bayProgress(i)) }} aria-label={app.label}>
            <h2>
              <a href={app.href} rel="noreferrer" target="_blank" data-analytics-cta={`bay:${app.label}`}>
                {app.label}
              </a>
            </h2>
            <p className="den-platform">{app.platform}</p>
            <p>{app.line}</p>
            <p className={`den-led den-led-${leds[i] ?? "unknown"}`}>
              <span aria-hidden="true" /> {ledWord[leds[i] ?? "unknown"]}
            </p>
          </section>
        ))}
        <section className="den-exit" style={{ top: at(0.95) }} aria-label="Also">
          <p>
            I also work on{" "}
            {developerProjects.map((p, i) => (
              <span key={p.href}>
                <a href={p.href} rel="noreferrer" target="_blank">
                  {p.label}
                </a>
                {i < developerProjects.length - 2 ? ", " : i === developerProjects.length - 2 ? " and " : "."}
              </span>
            ))}
          </p>
        </section>
      </div>
      <SiteFooter />
    </div>
  );
}
