import { m, useReducedMotion } from "motion/react";
import {
  type CSSProperties,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { AlleyApp, Rect } from "~/components/alley/data.ts";
import type { StatusApp } from "~/lib/status.ts";

export const rectStyle = ([left, top, width, height]: Rect): CSSProperties => ({
  left: `${left}%`,
  top: `${top}%`,
  width: `${width}%`,
  height: `${height}%`,
});

/**
 * True once the image has loaded and decoded (or failed: then the overlays show anyway rather than never). Covers an
 * image that finished before hydration, where React never sees its `load` event.
 */
export function useDecoded(): [RefObject<HTMLImageElement | null>, boolean, () => void] {
  const ref = useRef<HTMLImageElement>(null);
  const [ready, setReady] = useState(false);
  const settle = useCallback(() => {
    const img = ref.current;
    if (!img) return;
    // decode() can reject for a broken file; either way the image is as ready as it will get.
    img
      .decode()
      .catch(() => undefined)
      .then(() => setReady(true));
  }, []);
  useEffect(() => {
    if (ref.current?.complete) settle();
  }, [settle]);
  return [ref, ready, settle];
}

/** `<picture>` of an alley cut-out: AVIF first, WebP fallback, a small and a large file. */
export function Cutout({
  base,
  w,
  h,
  eager,
  priority,
  sizes,
  className,
  heights = [640, 1200],
  imgRef,
  onSettle,
}: {
  base: string;
  w: number;
  h: number;
  eager?: boolean;
  /** Fetch ahead of other images (houses on screen at rest). */
  priority?: boolean;
  sizes: string;
  className?: string;
  /** Pixel heights of the `-sm` and the full file. */
  heights?: readonly [number, number];
  imgRef?: Ref<HTMLImageElement>;
  /** Called on load or error (see `useDecoded`). */
  onSettle?: () => void;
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
        fetchPriority={priority ? "high" : undefined}
        height={h}
        loading={eager ? "eager" : "lazy"}
        onError={onSettle}
        onLoad={onSettle}
        ref={imgRef}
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
  const [imgRef, ready, settle] = useDecoded();
  const down = live?.status === "down";
  const { house } = app;
  const style = { "--w": house.w, "--h": house.h, "--s": house.scale, "--i": index, "--ink": app.ink } as CSSProperties;
  return (
    <li className={`house${down ? " is-down" : ""}`} data-app={app.id} data-ready={ready || undefined} style={style}>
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
        {/* Every house loads eagerly (about 22 KB each): native lazy loading left on-screen houses blank, with their
            sign, shutter and plate floating over the skyline. The house shows as one piece once decoded. */}
        <Cutout
          base={house.src}
          eager
          h={house.h}
          imgRef={imgRef}
          onSettle={settle}
          priority={index < 4}
          sizes={houseSizes}
          w={house.w}
        />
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
