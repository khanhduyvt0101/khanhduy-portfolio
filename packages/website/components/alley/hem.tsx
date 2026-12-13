import "~/components/alley/street.css";
import "~/components/alley/alley.css";
import "~/components/alley/paper.css";
import "@fontsource/bungee/400.css";
import "@fontsource/be-vietnam-pro/400.css";
import "@fontsource/be-vietnam-pro/600.css";
import "@fontsource/be-vietnam-pro/800.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";

import Lenis from "lenis";
import { LazyMotion, MotionConfig, m, useMotionValue, useScroll, useTransform } from "motion/react";
import { type CSSProperties, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CardSheet } from "~/components/alley/card-sheet.tsx";
import { alleyApps, workshop } from "~/components/alley/data.ts";
import { Cutout, House, rectStyle, useDecoded } from "~/components/alley/house.tsx";
import { Envelope, Nav, ShipLog } from "~/components/alley/sections.tsx";
import { developerProjects } from "~/lib/profile.ts";
import { type Sky, type Status, isStale, releasesLabel, stampTime } from "~/lib/status.ts";

const loadFeatures = () => import("~/components/alley/motion-features.ts").then((mod) => mod.default);

/** Pan mode = the pinned street that scrolls sideways. Same query as `.pan` in alley.css. */
const PAN_QUERY = "(min-width: 900px) and (min-height: 560px) and (prefers-reduced-motion: no-preference)";
/** Scroll distance per pixel of pan: a little over 1 so the walk feels unhurried. */
const PAN_RATE = 1.15;

function useMedia(query: string): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const update = () => setOn(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, [query]);
  return on;
}

export interface HemProps {
  status: Status | null;
  now: number;
  sky: Sky;
}

/** Hẻm KD: a miniature Saigon alley at night where every lit house is a shipping app (spec: fable-spec.md). */
export function HemKd({ status, now, sky }: HemProps): ReactNode {
  const stale = isStale(status, now);
  const liveOf = useCallback((id: string) => status?.apps.find((a) => a.id === id), [status]);
  const pan = useMedia(PAN_QUERY);
  const finePointer = useMedia("(pointer: fine)");
  const [openId, setOpenId] = useState<string | null>(null);
  const [peek, setPeek] = useState<string | null>(null);
  const [centred, setCentred] = useState<string | null>(null);
  const [panPx, setPanPx] = useState(0);
  const sectionRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const streetRef = useRef<HTMLOListElement>(null);
  const lenisRef = useRef<Lenis | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());

  // Pan distance: how far the street is wider than the screen.
  const panMv = useMotionValue(0);
  useEffect(() => {
    const street = streetRef.current;
    if (!pan || !street) {
      panMv.set(0);
      setPanPx(0);
      return;
    }
    const measure = () => {
      const px = Math.max(0, Math.round(street.scrollWidth - window.innerWidth));
      panMv.set(px);
      setPanPx(px);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(street);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [pan, panMv]);

  const { scrollYProgress } = useScroll({ target: sectionRef, offset: ["start start", "end end"] });
  const depth = (k: number) => () => -scrollYProgress.get() * panMv.get() * k;
  const skylineX = useTransform(depth(0.15));
  const streetX = useTransform(depth(1));
  const wiresX = useTransform(depth(1.2));
  const fgX = useTransform(depth(1.35));
  const copyOpacity = useTransform(scrollYProgress, [0, 0.12], [1, 0]);
  const copyY = useTransform(scrollYProgress, [0, 0.12], [0, -40]);
  const hudOpacity = useTransform(scrollYProgress, [0.1, 0.18, 0.97, 1], [0, 1, 1, 0]);

  // Lenis: desktop pointer + pan mode only.
  useEffect(() => {
    if (!pan || !finePointer) return;
    const lenis = new Lenis({ lerp: 0.1, anchors: true });
    lenisRef.current = lenis;
    let raf = requestAnimationFrame(function loop(t) {
      lenis.raf(t);
      raf = requestAnimationFrame(loop);
    });
    return () => {
      cancelAnimationFrame(raf);
      lenis.destroy();
      lenisRef.current = null;
    };
  }, [pan, finePointer]);

  // Phones: the house centred in the strip rolls its shutter up.
  useEffect(() => {
    const street = streetRef.current;
    if (pan || !street) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) setCentred((e.target as HTMLElement).dataset.app ?? null);
      },
      { root: street, rootMargin: "0px -35% 0px -35%", threshold: 0 },
    );
    for (const li of street.querySelectorAll("li.house")) io.observe(li);
    return () => io.disconnect();
  }, [pan]);

  // Keyboard focus in pan mode: scroll the page so the focused house is centred (the stage never scrolls itself).
  const focusHouse = useCallback(
    (el: HTMLElement) => {
      const stage = stageRef.current;
      const section = sectionRef.current;
      if (stage) stage.scrollLeft = 0;
      if (!pan || !section || !panMv.get()) return;
      const li = el.closest("li") as HTMLElement | null;
      if (!li) return;
      const target = Math.min(Math.max(li.offsetLeft + li.offsetWidth / 2 - window.innerWidth / 2, 0), panMv.get());
      const progress = target / panMv.get();
      const top = section.offsetTop + progress * (section.offsetHeight - window.innerHeight);
      if (lenisRef.current) lenisRef.current.scrollTo(top, { duration: 0.6 });
      else window.scrollTo({ top, behavior: "smooth" });
    },
    [pan, panMv],
  );

  const close = useCallback(() => {
    const id = openId;
    setOpenId(null);
    if (id) buttons.current.get(id)?.focus({ preventScroll: true });
  }, [openId]);

  // Scroll lock while the stamp is open.
  useEffect(() => {
    if (!openId) return;
    lenisRef.current?.stop();
    const html = document.documentElement;
    const before = html.style.overflow;
    html.style.overflow = "hidden";
    return () => {
      html.style.overflow = before;
      lenisRef.current?.start();
    };
  }, [openId]);

  const openApp = alleyApps.find((a) => a.id === openId) ?? null;
  const sectionStyle = useMemo(
    () => (pan && panPx ? ({ "--pan-len": `${Math.round(panPx * PAN_RATE)}px` } as CSSProperties) : undefined),
    [pan, panPx],
  );
  const layerStyle = { "--pan-px": `${panPx}px` } as CSSProperties;

  return (
    <LazyMotion features={loadFeatures} strict>
      <MotionConfig reducedMotion="user">
        <div className="hem" data-sky={sky} id="top">
          <Nav />
          <section aria-labelledby="hero-title" className="alley" id="alley" ref={sectionRef} style={sectionStyle}>
            <div className="stage" ref={stageRef} style={layerStyle}>
              <picture aria-hidden="true" className="sky layer">
                <source srcSet="/alley/sky.avif" type="image/avif" />
                <img alt="" decoding="async" fetchPriority="high" height={941} src="/alley/sky.webp" width={1672} />
              </picture>
              <div aria-hidden="true" className="grade" />
              <m.div aria-hidden="true" className="skyline layer" style={{ x: skylineX }} />
              <m.div className="hero-copy" style={pan ? { opacity: copyOpacity, y: copyY } : undefined}>
                <p className="eyebrow">
                  <span lang="vi">Hẻm KD</span> · Khanh Duy, indie apps from Saigon
                </p>
                <h1 id="hero-title" lang="vi">
                  Một người. Một Mac mini. Bảy app đang chạy.
                </h1>
                <p className="hero-sub">One person. One Mac mini. Seven apps in production.</p>
              </m.div>
              <m.p aria-hidden="true" className="hero-hint" style={pan ? { opacity: copyOpacity } : undefined}>
                <span className="hint-pan">Scroll to walk the alley</span>
                <span className="hint-strip">Swipe the alley, tap a house</span>
                <i />
              </m.p>
              {pan ? (
                <m.div aria-hidden="true" className="hud" style={{ opacity: hudOpacity }}>
                  <p lang="vi">Hẻm KD · bảy căn nhà, bảy app</p>
                  <strong>Pick a house to open its stamp.</strong>
                  <div className="hud-bar">
                    <m.span style={{ scaleX: scrollYProgress }} />
                  </div>
                </m.div>
              ) : null}
              <div aria-hidden="true" className="road" />
              <m.ol
                aria-label="Seven apps, one house each"
                className="street layer"
                ref={streetRef}
                style={{ x: streetX }}
              >
                {alleyApps.map((app, i) => (
                  <House
                    app={app}
                    buttonRef={(el) => {
                      if (el) buttons.current.set(app.id, el);
                    }}
                    cardOpen={openId === app.id}
                    index={i}
                    key={app.id}
                    live={liveOf(app.id)}
                    onFocusHouse={focusHouse}
                    onOpen={() => setOpenId(app.id)}
                    onPeek={(on) => setPeek((p) => (on ? app.id : p === app.id ? null : p))}
                    open={openId === app.id}
                    shutterUp={peek === app.id || (!pan && centred === app.id) || openId === app.id}
                  />
                ))}
                <Workshop now={now} stale={stale} status={status} />
              </m.ol>
              <m.div aria-hidden="true" className="wires layer" style={{ x: wiresX }} />
              <m.div aria-hidden="true" className="fg layer" style={{ x: fgX }}>
                <Cutout
                  base="/alley/scooter"
                  className="fg-scooter"
                  h={420}
                  heights={[231, 420]}
                  sizes="13vh"
                  w={579}
                />
                <Cutout base="/alley/stools" className="fg-stools" h={300} heights={[165, 300]} sizes="18vh" w={666} />
              </m.div>
            </div>
          </section>
          <ShipLog status={status} />
          <Envelope />
          <CardSheet app={openApp} live={openApp ? liveOf(openApp.id) : undefined} onClose={close} stale={stale} />
        </div>
      </MotionConfig>
    </LazyMotion>
  );
}

/** The last building: the workshop with the Mac mini, its live plate and the "also work on" line. */
function Workshop({ status, stale, now }: { status: Status | null; stale: boolean; now: number }): ReactNode {
  const [imgRef, ready, settle] = useDecoded();
  const plate = !status ? (
    <>
      <b>No word from the Mac mini.</b>
      <span>Live status is unavailable right now.</span>
    </>
  ) : stale ? (
    <>
      <b>Last heard from the Mac mini</b>
      <span>{stampTime(status.updatedAt)}</span>
    </>
  ) : (
    <>
      <b>
        Mac mini · up {status.uptimeDays} {status.uptimeDays === 1 ? "day" : "days"}
      </b>
      <span>{releasesLabel(status)}</span>
      <span className="plate-time">
        Reported {Math.max(1, Math.round((now - Date.parse(status.updatedAt)) / 60000))} min ago
      </span>
    </>
  );
  return (
    <>
      <li
        className={`workshop${stale ? " is-stale" : ""}`}
        data-ready={ready || undefined}
        id="workshop"
        style={{ "--w": workshop.w, "--h": workshop.h } as CSSProperties}
      >
        <Cutout
          base="/alley/workshop"
          eager
          h={workshop.h}
          imgRef={imgRef}
          onSettle={settle}
          sizes="(min-width: 900px) 40vh, min(40vh, 80vw)"
          w={workshop.w}
        />
        <span aria-hidden="true" className="ws-board" style={rectStyle(workshop.board)}>
          <span>Xưởng KD</span>
        </span>
        <span aria-hidden="true" className="ws-monitor" style={rectStyle(workshop.monitor)} />
        <span aria-hidden="true" className="ws-mini" style={rectStyle(workshop.mini)} />
      </li>
      <li className="ws-note">
        <h2 className="ws-title">The workshop</h2>
        <p className="ws-plate" role="status">
          {plate}
        </p>
        <p className="ws-also">
          I also work on{" "}
          {developerProjects.map((p, i) => (
            <span key={p.href}>
              <a data-analytics-cta={`developer_showcase:${p.label}`} href={p.href} rel="noopener" target="_blank">
                {p.label}
              </a>
              {i < developerProjects.length - 2 ? ", " : i === developerProjects.length - 2 ? " and " : "."}
            </span>
          ))}
        </p>
      </li>
    </>
  );
}
