import type { ReactNode } from "react";
import { developerProjects } from "~/lib/profile.ts";
import { isStale, type Status, type StatusApp, shortDate } from "~/lib/status.ts";
import { bootsOn, type MiniApp, miniApps } from "./apps.ts";
import { type IconName, iconPaths } from "./icons.ts";

/**
 * The server-rendered half of the page: the live status line of each app, the app card, the HTML app list (the
 * complete site without WebGL, and the "Skip to apps" target) and the footer.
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

/** One row of round glass icon buttons: email first, then every profile. */
export function SocialIcons({ className }: { className?: string }): ReactNode {
  return (
    <ul aria-label="Find me online" className={`socials ${className ?? ""}`}>
      <li>
        <a
          aria-label="Email khanhduyvt0101@gmail.com"
          data-analytics-cta="contact:email"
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

/** What the Mac mini last reported for one app; never more than it reported. */
export function liveLine(app: MiniApp, { status, now }: Live): { tone: "up" | "down" | "beta" | "none"; text: string } {
  const s: StatusApp | undefined = status?.apps.find((a) => a.id === app.id);
  if (!status || !s) return { tone: "none", text: "Live status unavailable" };
  const stale = isStale(status, now);
  const version = s.version ? ` · v${s.version.replace(/^v/, "")}` : "";
  const released = s.lastRelease ? ` · updated ${shortDate(s.lastRelease)}` : "";
  if (stale) return { tone: "none", text: `Last report ${shortDate(status.updatedAt)}${version}` };
  if (s.status === "down") return { tone: "down", text: `Down right now${version}` };
  if (s.status === "beta") return { tone: "beta", text: `In beta${version}${released}` };
  return { tone: "up", text: `Live${version}${released}` };
}

function ArrowIcon(): ReactNode {
  return (
    <svg
      aria-hidden="true"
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

export function AppCard({ app, live, onEject }: { app: MiniApp | null; live: Live; onEject: () => void }): ReactNode {
  if (!app) return null;
  const l = liveLine(app, live);
  return (
    <article aria-label={`${app.label}, running on the Mac mini`} className="card" key={app.slug}>
      <img alt="" className="card-icon" height={52} src={app.icon} width={52} />
      <div className="card-body">
        <p className="card-kicker">
          <span>{app.platform}</span>
          <span aria-hidden="true">·</span>
          <span>{app.host}</span>
          <span className="chip">{app.note ?? app.price}</span>
        </p>
        <h2 className="card-title">{app.label}</h2>
        <p className="card-line">{app.line}</p>
        <p className="card-status">
          <StatusDot tone={l.tone} />
          {l.text}
        </p>
      </div>
      <div className="card-actions">
        <a
          className="btn btn-primary"
          data-analytics-cta={`owner_showcase:${app.label}`}
          href={app.href}
          rel="noopener"
          target="_blank"
        >
          Open {app.label}
          <ArrowIcon />
        </a>
        <button aria-label={`Eject ${app.label}`} className="btn btn-ghost" onClick={onEject} type="button">
          Eject
        </button>
      </div>
    </article>
  );
}

export function AppList({ live, onBoot }: { live: Live; onBoot?: (slug: string) => void }): ReactNode {
  return (
    <section aria-labelledby="apps-title" className="apps" id="apps">
      <div className="apps-head">
        <h2 id="apps-title">The apps</h2>
        <p>Seven apps I design, build and ship myself. Each one boots on the Mac mini above.</p>
      </div>
      <ol className="apps-list">
        {miniApps.map((app, i) => {
          const l = liveLine(app, live);
          return (
            <li className="app" id={`app-${app.slug}`} key={app.slug}>
              <img alt="" className="app-icon" height={56} loading="lazy" src={app.icon} width={56} />
              <div className="app-text">
                <h3>
                  {app.label} <span className="chip">{app.note ?? app.price}</span>
                </h3>
                <p className="app-line">{app.line}</p>
                <p className="app-meta">
                  {app.platform} · {bootsOn(app)}
                </p>
                <p className="app-status">
                  <StatusDot tone={l.tone} />
                  {l.text}
                </p>
              </div>
              <div className="app-actions">
                <a
                  className="btn btn-primary"
                  data-analytics-cta={`footer:${app.label}`}
                  href={app.href}
                  rel="noopener"
                  target="_blank"
                >
                  Open {app.label}
                  <ArrowIcon />
                </a>
                {onBoot ? (
                  <button className="btn btn-ghost boot-btn" onClick={() => onBoot(app.slug)} type="button">
                    <kbd>{i + 1}</kbd> Boot on the Mac mini
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function MiniFooter({ status, now }: Live): ReactNode {
  return (
    <footer className="foot" id="contact">
      <p className="foot-also">
        I also work on{" "}
        {developerProjects.map((p, i) => (
          <span key={p.href}>
            <a data-analytics-cta={`developer_showcase:${p.label}`} href={p.href} rel="noopener" target="_blank">
              {p.label}
            </a>
            {i < developerProjects.length - 2 ? ", " : i === developerProjects.length - 2 ? " and " : ""}
          </span>
        ))}
        .
      </p>
      <div className="foot-contact">
        <a className="foot-mail" data-analytics-cta="contact:Email" href="mailto:khanhduyvt0101@gmail.com">
          khanhduyvt0101@gmail.com
        </a>
        <SocialIcons className="foot-icons" />
      </div>
      {status ? (
        <p className="foot-status">
          The Mac mini last reported on {shortDate(status.updatedAt)}
          {isStale(status, now) ? "." : `, up ${status.uptimeDays} ${status.uptimeDays === 1 ? "day" : "days"}.`}
        </p>
      ) : null}
      <p className="foot-sign">Khanh Duy · Ho Chi Minh City</p>
    </footer>
  );
}
