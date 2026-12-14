import "./sections.css";
import type { CSSProperties, ReactNode } from "react";
import { isStale, type Status, type StatusApp } from "~/lib/status.ts";
import { type MiniApp, miniApps } from "./apps.ts";
import { type IconName, iconPaths } from "./icons.ts";

export { MiniFooter } from "./footer.tsx";

/**
 * The server-rendered half of the page: the live status line of each app, the docked app card, the HTML app list
 * (the complete site without WebGL, and the `#apps` deep-link target) and the footer (`footer.tsx`).
 */

export const socials = [
  ["GitHub", "https://github.com/khanhduyvt0101", "github"],
  ["LinkedIn", "https://www.linkedin.com/in/buitrongkhanhduy/", "linkedin"],
  ["X", "https://x.com/khanhduyvt", "x"],
  ["Threads", "https://www.threads.net/@_khanhduy", "threads"],
  ["Instagram", "https://www.instagram.com/_khanhduy/", "instagram"],
  ["Facebook", "https://www.facebook.com/khanhduyvt0101", "facebook"],
  ["Strava", "https://strava.app.link/cPWy22txK5b", "strava"],
  ["Hevy", "https://hevy.com/user/khanhduyvt0101", "hevy"],
] as const;

/** One row of round glass icon buttons (the hero only): email first, then every profile. */
export function SocialIcons({ className }: { className?: string }): ReactNode {
  return (
    <ul aria-label="Find me online" className={`socials ${className ?? ""}`}>
      <li>
        <a
          aria-label="Email khanhduyvt0101@gmail.com"
          data-analytics-cta="contact:Email"
          href="mailto:khanhduyvt0101@gmail.com"
          data-tip="Email"
        >
          <Icon name="email" />
        </a>
      </li>
      {socials.map(([label, href, icon]) => (
        <li key={href}>
          <a
            aria-label={label}
            data-analytics-cta={label === "LinkedIn" ? "contact:LinkedIn" : undefined}
            href={href}
            rel="me noopener"
            target="_blank"
            data-tip={label}
          >
            <Icon name={icon} />
          </a>
        </li>
      ))}
    </ul>
  );
}

function Icon({ name }: { name: IconName }): ReactNode {
  return (
    <svg aria-hidden="true" fill="currentColor" focusable="false" height="20" viewBox="0 0 24 24" width="20">
      <path d={iconPaths[name]} />
    </svg>
  );
}

export interface Live {
  status: Status | null;
  now: number;
}

/** One app's status chip from the live status feed; never more than the feed says, and no infrastructure detail. */
export function liveLine(app: MiniApp, { status, now }: Live): { tone: "up" | "down" | "beta" | "none"; text: string } {
  const s: StatusApp | undefined = status?.apps.find((a) => a.id === app.id);
  if (!status || !s) return { tone: "none", text: "Live status unavailable" };
  const version = s.version ? ` · v${s.version.replace(/^v/, "")}` : "";
  if (isStale(status, now)) return { tone: "none", text: version ? version.slice(3) : "Live status unavailable" };
  if (s.status === "down") return { tone: "down", text: `Down right now${version}` };
  if (s.status === "beta") return { tone: "beta", text: `In beta${version}` };
  return { tone: "up", text: `Live${version}` };
}

/** The quiet platform line: "Mac", "iPhone & Apple Watch", "Web". */
export function platformLine(app: Pick<MiniApp, "platform">): string {
  return app.platform.replace(" + Watch", " & Apple Watch").replace(" + widgets", " & widgets");
}

export function ArrowIcon(): ReactNode {
  return (
    <svg
      aria-hidden="true"
      className="arrow"
      fill="none"
      height="14"
      stroke="currentColor"
      strokeWidth="2"
      viewBox="0 0 24 24"
      width="14"
    >
      <path d="M7 17 17 7M8 7h9v9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function StatusDot({ tone }: { tone: string }): ReactNode {
  return <span aria-hidden="true" className={`dot dot-${tone}`} />;
}

const tinted = (app: MiniApp) => ({ "--tint": app.tint }) as CSSProperties;

/** The quiet action pill of a card: the whole card is the link, this only shows where it goes. */
function Pill(): ReactNode {
  return (
    <span aria-hidden="true" className="pill">
      Visit site
      <ArrowIcon />
    </span>
  );
}

/** The app docked on the desk's Mac mini, floating over the desk: one link to its site and the eject control. */
export function AppCard({ app, live, onEject }: { app: MiniApp | null; live: Live; onEject: () => void }): ReactNode {
  if (!app) return null;
  const l = liveLine(app, live);
  return (
    <article aria-label={`${app.label} on the Mac mini`} className="card" key={app.slug} style={tinted(app)}>
      <div className="card-head">
        <img alt={`${app.label} app icon`} className="card-icon" height={64} src={app.icon} width={64} />
        <div className="card-name">
          <h2 className="card-title">
            <a
              className="card-link"
              data-analytics-cta={`owner_showcase:${app.label}`}
              href={app.href}
              rel="noopener"
              target="_blank"
            >
              {app.label}
              <span className="sr-only"> (opens {app.host})</span>
            </a>
          </h2>
          <p className="card-platform">
            {platformLine(app)} <span className="chip">{app.note ?? app.price}</span>
          </p>
        </div>
      </div>
      <p className="card-line">{app.line}</p>
      <div className="card-foot">
        <p className="card-status">
          <StatusDot tone={l.tone} />
          {l.text}
        </p>
        <Pill />
      </div>
      <button aria-label={`Eject ${app.label}`} className="card-eject" onClick={onEject} type="button">
        <svg
          aria-hidden="true"
          fill="none"
          height="18"
          stroke="currentColor"
          strokeWidth="1.8"
          viewBox="0 0 24 24"
          width="18"
        >
          <path d="M12 5 5 13h14z" strokeLinejoin="round" />
          <path d="M5 18h14" strokeLinecap="round" />
        </svg>
      </button>
    </article>
  );
}

/** Every app as a card with its real screenshot; the first one spans the row. */
export function AppList({ live }: { live: Live }): ReactNode {
  return (
    <section aria-labelledby="apps-title" className="apps" id="apps">
      <div className="apps-head">
        <h2 id="apps-title">Apps</h2>
        <p>Seven small apps I design, build and ship myself, each with its own site.</p>
      </div>
      <ol className="apps-list">
        {miniApps.map((app) => {
          const l = liveLine(app, live);
          const tall = app.shot.h > app.shot.w;
          return (
            <li className="app" id={`app-${app.slug}`} key={app.slug} style={tinted(app)}>
              <div className="app-shot" data-tall={tall ? "" : undefined}>
                <img
                  alt={`Screenshot of ${app.label}`}
                  decoding="async"
                  height={app.shot.h}
                  loading="lazy"
                  src={app.shot.src}
                  width={app.shot.w}
                />
              </div>
              <div className="app-body">
                <div className="app-head">
                  <img
                    alt={`${app.label} app icon`}
                    className="app-icon"
                    height={64}
                    loading="lazy"
                    src={app.icon}
                    width={64}
                  />
                  <span className="chip">{app.note ?? app.price}</span>
                </div>
                <h3 className="app-name">
                  <a
                    className="app-link"
                    data-analytics-cta={`owner_showcase:${app.label}`}
                    href={app.href}
                    rel="noopener"
                    target="_blank"
                  >
                    {app.label}
                    <span className="sr-only"> (opens {app.host})</span>
                  </a>
                </h3>
                <p className="app-platform">{platformLine(app)}</p>
                <p className="app-line">{app.line}</p>
                <div className="app-foot">
                  <p className="app-status">
                    <StatusDot tone={l.tone} />
                    {l.text}
                  </p>
                  <Pill />
                </div>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
