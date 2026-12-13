import type { ReactNode } from "react";

/** Deterministic small number from a string (rotation and ink jitter of a postmark stay the same on every render). */
export function seeded(key: string, span: number): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return (((h >>> 0) % 1000) / 1000) * span * 2 - span;
}

/**
 * A cancellation postmark: two rings, `SÀI GÒN · KD` and the date on a text path, the app and version in the
 * middle and wavy cancel lines. `feTurbulence` + `feDisplacementMap` break the ink up like a real rubber stamp.
 */
export function Postmark({
  id,
  title,
  version,
  date,
  size = 168,
  cancel = true,
  line,
}: {
  id: string;
  title: string;
  version: string;
  /** Replaces the version line (e.g. "WEB" for a web deploy). */
  line?: string;
  date: string;
  size?: number;
  cancel?: boolean;
}): ReactNode {
  const uid = id.replace(/[^a-z0-9-]/gi, "");
  const seed = Math.round(Math.abs(seeded(uid, 50)));
  return (
    <svg
      aria-hidden="true"
      className="postmark-svg"
      height={size}
      viewBox={cancel ? "0 0 300 180" : "0 0 180 180"}
      width={cancel ? (size * 300) / 180 : size}
    >
      <defs>
        <filter id={`ink-${uid}`} x="-10%" y="-10%" width="120%" height="120%">
          <feTurbulence baseFrequency="0.9" numOctaves="2" seed={seed} type="fractalNoise" />
          <feColorMatrix values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -2.2 1.6" />
          <feComposite in="SourceGraphic" operator="in" result="speckled" />
          <feTurbulence baseFrequency="0.035" numOctaves="1" seed={seed + 3} type="turbulence" result="warp" />
          <feDisplacementMap in="speckled" in2="warp" scale="3" />
        </filter>
        <path d="M28,90 a62,62 0 0,1 124,0" id={`top-${uid}`} />
        <path d="M18,90 a72,72 0 0,0 144,0" id={`bot-${uid}`} />
      </defs>
      <g fill="none" filter={`url(#ink-${uid})`} stroke="currentColor">
        <circle cx="90" cy="90" r="82" strokeWidth="4" />
        <circle cx="90" cy="90" r="50" strokeWidth="2.5" />
        <text fill="currentColor" fontSize="16" letterSpacing="3" stroke="none" textAnchor="middle">
          <textPath href={`#top-${uid}`} startOffset="50%">
            SÀI GÒN · KD
          </textPath>
        </text>
        <text fill="currentColor" fontSize="13" letterSpacing="1.5" stroke="none" textAnchor="middle">
          <textPath href={`#bot-${uid}`} startOffset="50%">
            {date}
          </textPath>
        </text>
        <text
          fill="currentColor"
          fontSize={title.length > 10 ? 12.5 : 15}
          fontWeight="700"
          stroke="none"
          textAnchor="middle"
          x="90"
          y="86"
        >
          {title.toUpperCase()}
        </text>
        <text fill="currentColor" fontSize="17" stroke="none" textAnchor="middle" x="90" y="108">
          {line ?? (version ? `v${version}` : "—")}
        </text>
        {cancel
          ? [0, 1, 2, 3, 4].map((i) => (
              <path
                d={`M176 ${46 + i * 22} q15 -9 30 0 t30 0 t30 0 t30 0`}
                key={i}
                strokeLinecap="round"
                strokeWidth="4"
              />
            ))
          : null}
      </g>
    </svg>
  );
}
