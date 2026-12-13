import { m } from "motion/react";
import type { ReactNode } from "react";
import type { AlleyApp } from "~/components/alley/data.ts";
import { Postmark } from "~/components/alley/postmark.tsx";
import { type StatusApp, shortDate } from "~/lib/status.ts";

const statusText = (live: StatusApp | undefined, stale: boolean) => {
  if (!live) return { label: "No signal", tone: "unknown" };
  if (live.status === "down") return { label: "Down right now", tone: "down" };
  const label = live.status === "beta" ? "Running · beta" : "Running";
  return { label: stale ? `${label} (last heard)` : label, tone: stale ? "unknown" : "up" };
};

/**
 * One perforated stamp: denomination corner, screenshot and a Braun-style spec sheet with the live values. The
 * screenshot frame is the shared-layout element that lifts out of the house's doorway.
 */
export function StampCard({
  app,
  live,
  stale,
  headingId,
}: {
  app: AlleyApp;
  live: StatusApp | undefined;
  stale: boolean;
  headingId: string;
}): ReactNode {
  const status = statusText(live, stale);
  const portrait = app.shot.h > app.shot.w;
  return (
    <article className="stamp" data-portrait={portrait || undefined}>
      <div className="stamp-paper">
        <m.div
          className="stamp-shot"
          layoutId={`shot-${app.id}`}
          transition={{ type: "spring", stiffness: 170, damping: 24 }}
        >
          <img
            alt={`${app.label} screenshot`}
            decoding="async"
            height={app.shot.h}
            src={app.shot.src}
            width={app.shot.w}
          />
        </m.div>
        <div className="stamp-body">
          <div className="stamp-top">
            <p className="stamp-model">{app.model}</p>
            <p className="stamp-denom" data-price={app.price}>
              <span>{app.price}</span>
              {app.note ? <small>{app.note.replace(/^Beta · /, "")}</small> : null}
            </p>
          </div>
          <div className="stamp-title">
            <img alt="" className="stamp-icon" height={56} src={app.icon} width={56} />
            <div>
              <h2 id={headingId}>{app.label}</h2>
              <p>{app.platform}</p>
            </div>
          </div>
          <p className="stamp-desc">{app.description}</p>
          <dl className="spec">
            <div>
              <dt>Model</dt>
              <dd>{app.model}</dd>
            </div>
            <div>
              <dt>Platform</dt>
              <dd>{app.platform}</dd>
            </div>
            <div>
              <dt>Price</dt>
              <dd>{app.note ? `${app.price} · ${app.note.replace(/^Beta · /, "")}` : app.price}</dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd className="live" data-tone={status.tone}>
                <i aria-hidden="true" />
                {status.label}
              </dd>
            </div>
            <div>
              <dt>Version</dt>
              <dd className="live">{live?.version ? live.version : "—"}</dd>
            </div>
            <div>
              <dt>Last release</dt>
              <dd className="live">{live?.lastRelease ? shortDate(live.lastRelease) : "—"}</dd>
            </div>
          </dl>
          <a
            className="stamp-cta"
            data-analytics-cta={`owner_showcase:${app.label}`}
            href={app.href}
            rel="noopener"
            target="_blank"
          >
            Visit {app.host} <span aria-hidden="true">↗</span>
          </a>
        </div>
        {live?.lastRelease ? (
          <div className="stamp-cancel">
            <Postmark
              cancel={false}
              date={shortDate(live.lastRelease)}
              id={`card-${app.id}`}
              size={104}
              title={app.label}
              version={live.version}
            />
          </div>
        ) : null}
      </div>
    </article>
  );
}
