import "./footer.css";
import { type ReactNode, useEffect, useState } from "react";
import { developerProjects } from "~/lib/profile.ts";
import { isStale, type Status, stampTime } from "~/lib/status.ts";
import { miniApps } from "./apps.ts";

/**
 * The footer: a contact call to action (mail link + copy), the apps, the other work, the time in Ho Chi Minh City and
 * the Mac mini's last report, then the signature bar. Server-rendered; only the clock and the copy button need
 * JavaScript. No socials here: they live in the hero.
 */

const email = "khanhduyvt0101@gmail.com";

/** "21:04" in Saigon (stable between server and browser). */
function saigonClock(ms: number): string {
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "Asia/Ho_Chi_Minh",
  }).format(ms);
}

/** The local time, re-rendered at the start of every minute. */
function useMinute(start: number): number {
  const [now, setNow] = useState(start);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      setNow(Date.now());
      timer = setTimeout(tick, 60_000 - (Date.now() % 60_000) + 50);
    };
    tick();
    return () => clearTimeout(timer);
  }, []);
  return now;
}

/** The Mac mini's own line: pulsing only while its report is fresh; an old or missing report says so. */
function macMiniLine(status: Status | null, now: number): { tone: "up" | "none"; text: string } {
  if (!status) return { tone: "none", text: "The Mac mini has not reported yet." };
  if (isStale(status, now)) return { tone: "none", text: `The Mac mini last reported ${stampTime(status.updatedAt)}.` };
  const days = `${status.uptimeDays} ${status.uptimeDays === 1 ? "day" : "days"}`;
  return { tone: "up", text: `Mac mini up ${days}, last report ${stampTime(status.updatedAt)}.` };
}

function CopyButton(): ReactNode {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(email);
      setCopied(true);
    } catch {
      // No clipboard permission: the mail link still works.
    }
  };
  return (
    <>
      <button className="foot-copy" data-analytics-cta="contact:Email" onClick={copy} type="button">
        <svg
          aria-hidden="true"
          fill="none"
          height="16"
          stroke="currentColor"
          strokeWidth="1.8"
          viewBox="0 0 24 24"
          width="16"
        >
          {copied ? (
            <path d="m5 12.5 4.5 4.5L19 7.5" strokeLinecap="round" strokeLinejoin="round" />
          ) : (
            <>
              <rect height="12" rx="2.5" width="12" x="8.5" y="8.5" />
              <path d="M15.5 5.5v-.5a2 2 0 0 0-2-2H5.5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h.5" strokeLinecap="round" />
            </>
          )}
        </svg>
        <span>{copied ? "Copied" : "Copy"}</span>
        <span className="sr-only"> email address</span>
      </button>
      <span aria-live="polite" className="sr-only">
        {copied ? "Email address copied" : ""}
      </span>
    </>
  );
}

/** The hand-drawn KD of `public/brand/kd-signature.svg`, inlined so it takes the LED white. */
function Signature(): ReactNode {
  return (
    <svg aria-label="Khanh Duy signature" className="foot-sig" role="img" viewBox="0 0 176 56">
      <path
        d="M17.5 43.5c3.6-12.9 8.8-24 17-31.1M29.5 32.6c13.5-14.5 27.3-22 34-15.7 6.2 5.9-10.2 15.4-33.1 18.8 12.9.4 23.3 4.9 31.4 12.5M77.5 46.2c4.9-13.7 10.4-25 18.1-33.7m-5.1 10.7c17.5-11.1 41.3-8.7 49.5 5.8 9.9 17.4-13.8 29-38.2 21.4-13.3-4.1-17.3-14.9-8.3-20.2"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="5.6"
      />
      <path
        d="M138.7 33.3c9.4-.8 17.8-4.5 25-10.9"
        fill="none"
        stroke="#14b8a6"
        strokeLinecap="round"
        strokeWidth="5.6"
      />
    </svg>
  );
}

export function MiniFooter({ status, now: served }: { status: Status | null; now: number }): ReactNode {
  const now = useMinute(served);
  const mini = macMiniLine(status, now);
  const year = new Date(served).getUTCFullYear();
  return (
    <footer className="foot" id="contact">
      <div className="foot-inner">
        <section aria-labelledby="foot-title" className="foot-cta">
          <p className="foot-kicker">Say hello</p>
          <h2 className="foot-title" id="foot-title">
            Have an idea? <span>Let's talk.</span>
          </h2>
          <div className="foot-mail-row">
            <a className="foot-mail" data-analytics-cta="contact:Email" href={`mailto:${email}`}>
              {email}
            </a>
            <CopyButton />
          </div>
        </section>

        <div className="foot-grid">
          <nav aria-labelledby="foot-apps" className="foot-col">
            <h3 id="foot-apps">Apps</h3>
            <ul>
              {miniApps.map((app) => (
                <li key={app.slug}>
                  <a
                    className="foot-app"
                    data-analytics-cta={`footer:${app.label}`}
                    href={app.href}
                    rel="noopener"
                    target="_blank"
                  >
                    <img alt="" height={24} loading="lazy" src={app.icon} width={24} />
                    <span>{app.label}</span>
                    {app.note ? <span className="foot-tag">Beta</span> : null}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
          <section aria-labelledby="foot-also" className="foot-col">
            <h3 id="foot-also">Also working on</h3>
            <ul>
              {developerProjects.map((p) => (
                <li key={p.href}>
                  <a data-analytics-cta={`developer_showcase:${p.label}`} href={p.href} rel="noopener" target="_blank">
                    {p.label}
                  </a>
                </li>
              ))}
            </ul>
          </section>
          <section aria-labelledby="foot-now" className="foot-col">
            <h3 id="foot-now">Right now</h3>
            <p className="foot-clock">
              <time dateTime={new Date(now).toISOString()}>{saigonClock(now)}</time>
              <span>in Ho Chi Minh City (GMT+7)</span>
            </p>
            <p className="foot-mini">
              <span aria-hidden="true" className={`foot-dot foot-dot-${mini.tone}`} />
              {mini.text}
            </p>
          </section>
        </div>

        <div className="foot-bar">
          <p>© {year} Khanh Duy · Made in Ho Chi Minh City</p>
          <Signature />
          <a className="foot-top" href="#top">
            Back to top
            <svg
              aria-hidden="true"
              fill="none"
              height="14"
              stroke="currentColor"
              strokeWidth="2"
              viewBox="0 0 24 24"
              width="14"
            >
              <path d="M12 19V5m0 0-6 6m6-6 6 6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </a>
        </div>
      </div>
      <p aria-hidden="true" className="foot-mark">
        Khanh Duy
      </p>
    </footer>
  );
}
