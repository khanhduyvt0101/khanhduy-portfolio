import { m, useReducedMotion } from "motion/react";
import type { CSSProperties, ReactNode, Ref } from "react";
import type { AlleyApp, Rect } from "~/components/alley/data.ts";
import type { StatusApp } from "~/lib/status.ts";

export const rectStyle = ([left, top, width, height]: Rect): CSSProperties => ({
  left: `${left}%`,
  top: `${top}%`,
  width: `${width}%`,
  height: `${height}%`,
});

/** `<picture>` of an alley cut-out: AVIF first, WebP fallback, a small and a large file. */
export function Cutout({
  base,
  w,
  h,
  eager,
  sizes,
  className,
  heights = [640, 1200],
}: {
  base: string;
  w: number;
  h: number;
  eager?: boolean;
  sizes: string;
  className?: string;
  /** Pixel heights of the `-sm` and the full file. */
  heights?: readonly [number, number];
}): ReactNode {
  const small = Math.round((w * heights[0]) / h);
  const large = Math.round((w * heights[1]) / h);
  const set = (ext: string) => `${base}-sm.${ext} ${small}w, ${base}.${ext} ${large}w`;
  return (
    <picture className={className}>
      <source sizes={sizes} srcSet={set("avif")} type="image/avif" />
      <img
        alt=""
        decoding="async"
        draggable={false}
        height={h}
        loading={eager ? "eager" : "lazy"}
        sizes={sizes}
        src={`${base}-sm.webp`}
        srcSet={set("webp")}
        width={w}
      />
    </picture>
  );
}

export const houseSizes = "(min-width: 900px) and (min-height: 560px) 30vh, min(28vh, 66vw)";

/**
 * One lit tube house = one app. The sign is DOM text on the blank lightbox; the doorway holds the screenshot behind
 * a roller shutter that rolls up on hover, focus or (on phones) when the house is centred. Tapping opens the stamp.
 */
export function House({
  app,
  index,
  live,
  open,
  shutterUp,
  cardOpen,
  onOpen,
  onPeek,
  onFocusHouse,
  buttonRef,
}: {
  app: AlleyApp;
  index: number;
  live: StatusApp | undefined;
  open: boolean;
  shutterUp: boolean;
  cardOpen: boolean;
  onOpen: () => void;
  onPeek: (on: boolean) => void;
  onFocusHouse: (el: HTMLElement) => void;
  buttonRef: Ref<HTMLButtonElement>;
}): ReactNode {
  const reduce = useReducedMotion();
  const down = live?.status === "down";
  const { house } = app;
  const style = { "--w": house.w, "--h": house.h, "--s": house.scale, "--i": index, "--ink": app.ink } as CSSProperties;
  return (
    <li className={`house${down ? " is-down" : ""}`} data-app={app.id} style={style}>
      <button
        aria-describedby={`${app.id}-desc`}
        aria-expanded={cardOpen}
        aria-haspopup="dialog"
        aria-label={`${app.model} ${app.label}${down ? " (down right now)" : ""}: open the stamp`}
        className="house-hit"
        onBlur={() => onPeek(false)}
        onClick={onOpen}
        onFocus={(e) => {
          onPeek(true);
          onFocusHouse(e.currentTarget);
        }}
        onPointerEnter={(e) => e.pointerType === "mouse" && onPeek(true)}
        onPointerLeave={(e) => e.pointerType === "mouse" && onPeek(false)}
        ref={buttonRef}
        type="button"
      >
        <Cutout base={house.src} eager={index < 3} h={house.h} sizes={houseSizes} w={house.w} />
        <span aria-hidden="true" className="sign" style={rectStyle(house.sign)}>
          <span className="sign-text">{app.label}</span>
        </span>
        <span aria-hidden="true" className="door" style={rectStyle(house.door)}>
          {open ? null : (
            <m.span className="door-shot" layoutId={`shot-${app.id}`}>
              <img alt="" decoding="async" loading="lazy" src={app.shot.src} />
            </m.span>
          )}
          <m.span
            animate={reduce ? { opacity: shutterUp ? 0 : 1 } : { y: shutterUp ? "-88%" : "0%" }}
            className="shutter"
            initial={false}
            transition={reduce ? { duration: 0.25 } : { type: "spring", stiffness: 140, damping: 20 }}
          />
          <span className="door-plate">{app.model}</span>
        </span>
        <span aria-hidden="true" className="spill" />
      </button>
      <p className="sr-only" id={`${app.id}-desc`}>
        {app.platform}. {app.description} {app.price}
        {app.note ? `, ${app.note}` : ""}.
      </p>
      {/* For crawlers and screen-reader link lists; keyboard users reach the same link inside the stamp. */}
      <a className="sr-only" data-analytics-cta={`owner_showcase:${app.label}`} href={app.href} tabIndex={-1}>
        {app.label} website ({app.host})
      </a>
    </li>
  );
}
