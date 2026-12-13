import { m } from "motion/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { alleyApps } from "~/components/alley/data.ts";
import { Postmark, seeded } from "~/components/alley/postmark.tsx";
import { privacyNote } from "~/lib/privacy.ts";
import type { Status } from "~/lib/status.ts";
import { releasesDetail, releasesLabel, shortDate } from "~/lib/status.ts";

const socials = [
  ["GitHub", "https://github.com/khanhduyvt0101"],
  ["LinkedIn", "https://www.linkedin.com/in/buitrongkhanhduy/"],
  ["X", "https://x.com/khanhduyvt"],
  ["Threads", "https://www.threads.net/@_khanhduy"],
  ["Instagram", "https://www.instagram.com/_khanhduy/"],
  ["Facebook", "https://www.facebook.com/khanhduyvt0101"],
  ["Strava", "https://strava.app.link/cPWy22txK5b"],
  ["Hevy", "https://hevy.com/user/khanhduyvt0101"],
] as const;

/** Over the cream paper sections the nav turns into a paper bar with ink text (`data-on="paper"`). */
export function Nav(): ReactNode {
  const ref = useRef<HTMLElement>(null);
  const [onPaper, setOnPaper] = useState(false);
  useEffect(() => {
    const nav = ref.current;
    const papers = document.querySelectorAll(".log, .envelope");
    if (!nav || !papers.length) return;
    const under = new Set<Element>();
    // a strip as tall as the nav at the top of the viewport
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) under.add(e.target);
          else under.delete(e.target);
        }
        setOnPaper(under.size > 0);
      },
      { rootMargin: `0px 0px -${Math.max(0, window.innerHeight - nav.offsetHeight)}px 0px` },
    );
    for (const p of papers) io.observe(p);
    return () => io.disconnect();
  }, []);
  return (
    <header className="nav" data-on={onPaper ? "paper" : undefined} ref={ref}>
      <a aria-label="Khanh Duy, top of the page" className="nav-home" href="#top">
        <img alt="" height={28} src="/brand/kd-signature-icon.svg" width={28} />
        <span>Khanh Duy</span>
      </a>
      <nav aria-label="Sections">
        <a href="#alley">Apps</a>
        <a href="#log">Ship log</a>
        <a href="#contact">Contact</a>
      </nav>
    </header>
  );
}

const SITE_ID = "kd-00";
const appName = (id: string) =>
  id === SITE_ID ? "khanhduy.com" : (alleyApps.find((a) => a.id === id)?.label ?? id.toUpperCase());
/** Each app stamps in its own sign colour; this site in post-office blue. */
const inkOf = (id: string) => alleyApps.find((a) => a.id === id)?.ink ?? "var(--post)";
/** Postmarks shown before "Show all": two rows on wide screens. */
const FIRST_MARKS = 8;

/** The post office sheet: one postmark per release the Mac mini reported. Nothing is shown that it did not report. */
export function ShipLog({ status }: { status: Status | null }): ReactNode {
  const all = status?.log ?? [];
  const [showAll, setShowAll] = useState(false);
  const log = showAll ? all : all.slice(0, FIRST_MARKS);
  return (
    <section aria-labelledby="log-title" className="log" id="log">
      <div className="log-inner">
        <header className="log-head">
          <p className="eyebrow" lang="vi">
            Sổ bưu điện
          </p>
          <h2 id="log-title">Ship log</h2>
          <p>
            Every release leaves a postmark.
            {status ? (
              <>
                {" "}
                <strong>{releasesLabel(status)}</strong>
                {releasesDetail(status) ? `: ${releasesDetail(status)}.` : "."}
              </>
            ) : null}
          </p>
        </header>
        {log.length ? (
          <ol className="log-grid">
            {log.map((entry, i) => {
              const key = `${entry.id}-${entry.kind}-${entry.version}-${entry.date}`;
              const rotate = seeded(key, 9);
              const web = entry.kind === "web";
              return (
                <li key={key}>
                  <m.div
                    className="log-mark"
                    style={{ color: inkOf(entry.id) }}
                    initial={{ opacity: 0, scale: 1.15, rotate: rotate - 6 }}
                    transition={{ type: "spring", stiffness: 380, damping: 18, delay: (i % 4) * 0.06 }}
                    viewport={{ once: true, margin: "0px 0px -12% 0px" }}
                    whileInView={{ opacity: 1, scale: 1, rotate }}
                  >
                    <Postmark
                      date={shortDate(entry.date).toUpperCase()}
                      id={`log-${i}`}
                      line={web ? (entry.version ? `WEB ${entry.version}` : "WEB") : undefined}
                      title={appName(entry.id)}
                      version={entry.version}
                    />
                  </m.div>
                  <p className="log-caption">
                    {appName(entry.id)}{" "}
                    {web
                      ? `web deploy${entry.version ? ` ${entry.version}` : ""}`
                      : entry.version
                        ? `v${entry.version}`
                        : ""}{" "}
                    · {shortDate(entry.date)}
                  </p>
                </li>
              );
            })}
          </ol>
        ) : null}
        {all.length > FIRST_MARKS ? (
          <button aria-expanded={showAll} className="log-more" onClick={() => setShowAll((v) => !v)} type="button">
            {showAll ? "Show fewer" : `Show all ${all.length} postmarks`}
          </button>
        ) : null}
        {all.length ? null : (
          <p className="log-empty">The post office has no releases on file right now. Check back soon.</p>
        )}
      </div>
    </section>
  );
}

/** The back of the envelope: write to me, the profiles, the signature and the privacy note. */
export function Envelope(): ReactNode {
  return (
    <footer className="envelope" id="contact">
      <div aria-hidden="true" className="envelope-flap" />
      <div className="envelope-body">
        <p className="eyebrow" lang="vi">
          Gửi thư
        </p>
        <h2 className="envelope-title">Write to me</h2>
        <a className="envelope-email" data-analytics-cta="contact:Email" href="mailto:khanhduyvt0101@gmail.com">
          khanhduyvt0101@gmail.com
        </a>
        <ul aria-label="Profiles" className="envelope-socials">
          {socials.map(([label, href]) => (
            <li key={href}>
              <a
                data-analytics-cta={label === "LinkedIn" ? "contact:LinkedIn" : undefined}
                href={href}
                rel="me noopener"
                target="_blank"
              >
                {label}
              </a>
            </li>
          ))}
        </ul>
        <div className="envelope-sign">
          <img alt="KD, Khanh Duy's signature" height={70} src="/brand/kd-signature.svg" width={220} />
          <p>Khanh Duy · Hẻm KD, Ho Chi Minh City</p>
        </div>
        <p className="envelope-privacy" id="privacy">
          <strong>Privacy.</strong> {privacyNote}
        </p>
      </div>
    </footer>
  );
}
