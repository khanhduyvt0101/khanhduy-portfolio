import { type CSSProperties, type ReactNode, useMemo, useState } from "react";
import { SiteFooter } from "~/components/site-footer.tsx";
import { bayLeds, ledWord } from "~/lib/leds.ts";
import { developerProjects } from "~/lib/profile.ts";
import type { Status } from "~/lib/status.ts";
import type { Tier } from "~/lib/tier.ts";
import { bayColor, exitLead, exitTitle, hero, homeApps } from "./copy.ts";
import { DenRender } from "./den-canvas.tsx";
import { DenStage } from "./den-stage.tsx";
import { STILL_POINTS } from "./film-player/stills.ts";
import { bayProgress } from "./scene/timeline.ts";
import "./den.css";

export { homeApps };

const bayHrefs = homeApps.map((a) => a.href);

/**
 * The home page: one LED, one machine, seven rooms. Every word is server-rendered HTML (crawlable, real anchors);
 * the fixed stage behind it (poster, scrubbed film, live corridor or stills, by tier) follows the scroll. The
 * server renders the neutral page; the client picks the tier after hydration (`lib/tier.ts`), which only changes
 * what the stage draws and, for `still`, the section layout below the hero (reduced motion is also matched in CSS,
 * so it never shifts).
 */
export function DenPage({ status, now }: { status: Status | null; now: number }): ReactNode {
  const leds = useMemo(() => bayLeds(status, now), [status, now]);
  const [tier, setTier] = useState<Tier | null>(null);
  const at = (p: number) => ({ "--at": p }) as CSSProperties;
  return (
    <div className="den" data-tier={tier ?? undefined}>
      <DenStage leds={leds} hrefs={bayHrefs} onTier={setTier} tier={tier} />
      <DenRender leds={leds} />
      <nav aria-label="Site" className="den-top">
        <a className="den-mark" href="#top">
          Duy
        </a>
        <a href="#contact">Contact</a>
      </nav>
      <nav aria-label="Apps" className="den-rail">
        {homeApps.map((app, i) => (
          <a
            aria-label={app.label}
            href={`#${app.id}`}
            key={app.id}
            style={{ "--bay": bayColor[i] } as CSSProperties}
            title={app.label}
          >
            <span aria-hidden="true" />
          </a>
        ))}
      </nav>
      <div className="den-track">
        <header className="den-hero" id="top">
          <h1>
            {hero.lines.map((line, i) => (
              <span className="den-line" key={line} style={{ "--i": i } as CSSProperties}>
                <span>{line}</span>{" "}
              </span>
            ))}
          </h1>
          <p className="den-sub">
            <span className="den-line" style={{ "--i": 3 } as CSSProperties}>
              <span>{hero.sub}</span>
            </span>
          </p>
          <p className="den-cue">
            <span className="den-line" style={{ "--i": 4 } as CSSProperties}>
              <span>{hero.cue}</span>
            </span>
          </p>
        </header>
        <div aria-hidden="true" className="den-dive" data-still="0" style={at(STILL_POINTS[0] ?? 0.22)} />
        {homeApps.map((app, i) => {
          const led = leds[i] ?? "unknown";
          return (
            <section
              aria-labelledby={`${app.id}-name`}
              className="den-bay"
              data-still={i + 1}
              id={app.id}
              key={app.id}
              style={at(bayProgress(i))}
            >
              <div className="den-card" style={{ "--bay": bayColor[i] } as CSSProperties}>
                <p className="den-index">
                  <img alt="" height={28} loading="lazy" src={`/den/icons/${app.id}.webp`} width={28} />
                  {String(i + 1).padStart(2, "0")} / {String(homeApps.length).padStart(2, "0")}
                </p>
                <h2 id={`${app.id}-name`}>
                  <a
                    data-analytics-cta={`owner_showcase:${app.label}`}
                    href={app.href}
                    rel="noreferrer"
                    target="_blank"
                  >
                    {app.label}
                  </a>
                </h2>
                <p className="den-platform">{app.platform}</p>
                <p className="den-line-copy">{app.line}</p>
                <p className="den-actions">
                  <a
                    href={app.href}
                    rel="noreferrer"
                    target="_blank"
                    data-analytics-cta={`owner_showcase:${app.label}:open`}
                  >
                    Open <span aria-hidden="true">↗</span>
                    <span className="sr-only"> {app.label}</span>
                  </a>
                  {led === "unknown" ? null : (
                    <span className={`den-led den-led-${led}`}>
                      <span aria-hidden="true" />
                      <span className="sr-only">Status: </span>
                      {ledWord[led]}
                    </span>
                  )}
                </p>
              </div>
            </section>
          );
        })}
        <section aria-labelledby="also-title" className="den-exit" data-still={STILL_POINTS.length - 1} id="also">
          <h2 id="also-title">{exitTitle}</h2>
          <p>
            {exitLead}{" "}
            {developerProjects.map((p, i) => (
              <span key={p.href}>
                <a data-analytics-cta={`developer_showcase:${p.label}`} href={p.href} rel="noreferrer" target="_blank">
                  {p.label}
                </a>
                {i < developerProjects.length - 1 ? ", " : "."}
              </span>
            ))}
          </p>
        </section>
      </div>
      <SiteFooter />
    </div>
  );
}
