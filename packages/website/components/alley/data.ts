import cafesignalIcon from "~/assets/products/cafesignal.webp";
import campuscueIcon from "~/assets/products/campuscue.webp";
import commentviaIcon from "~/assets/products/commentvia.webp";
import lofihoodIcon from "~/assets/products/lofihood.webp";
import movehaloIcon from "~/assets/products/movehalo.webp";
import spotterfuelIcon from "~/assets/products/spotterfuel.webp";
import wakearcIcon from "~/assets/products/wakearc.webp";
import { appLinks, webProducts } from "~/lib/profile.ts";

/** A rectangle in percent of its image: [left, top, width, height]. */
export type Rect = readonly [number, number, number, number];

/**
 * The cut-outs in `public/alley/` (Codex-generated miniature diorama, measured by
 * `_scratch/portfolio-research/process.py`): intrinsic size, share of the generated frame height (keeps every
 * storey at the same scale) and where the blank lightbox sign and the dark doorway sit.
 */
const houses = [
  { w: 878, h: 1766, scale: 0.9955, sign: [25.51, 65.35, 47.61, 4.36], door: [31.89, 77.97, 32.92, 12.91] },
  { w: 787, h: 1734, scale: 0.9775, sign: [22.36, 68.92, 55.91, 4.9], door: [27.32, 78.49, 41.93, 16.72] },
  { w: 808, h: 1761, scale: 0.9927, sign: [21.78, 73.94, 57.43, 4.32], door: [31.56, 81.77, 37.0, 14.42] },
  { w: 761, h: 1749, scale: 0.9859, sign: [20.24, 70.15, 63.99, 4.46], door: [27.86, 75.93, 47.83, 18.35] },
  { w: 866, h: 1741, scale: 0.9814, sign: [19.98, 69.56, 60.16, 5.46], door: [28.64, 76.22, 43.88, 18.44] },
  { w: 863, h: 1758, scale: 0.991, sign: [24.68, 68.15, 50.41, 4.95], door: [28.74, 74.69, 41.48, 19.57] },
  { w: 806, h: 1759, scale: 0.9915, sign: [20.72, 69.02, 59.06, 5.12], door: [27.42, 76.52, 44.91, 18.36] },
] as const satisfies readonly { w: number; h: number; scale: number; sign: Rect; door: Rect }[];

/** The workshop at the end of the alley: its blank board, monitor and Mac mini (percent of the image). */
export const workshop = {
  w: 971,
  h: 1541,
  board: [19, 43, 65, 7] as Rect,
  monitor: [47, 66, 15, 6.5] as Rect,
  mini: [40.5, 72.6, 5, 2] as Rect,
};

const icons: Record<string, string> = {
  LofiHood: lofihoodIcon,
  CafeSignal: cafesignalIcon,
  CampusCue: campuscueIcon,
  SpotterFuel: spotterfuelIcon,
  WakeArc: wakearcIcon,
  MoveHalo: movehaloIcon,
  CommentVia: commentviaIcon,
};

/** Screenshot of each app (`public/alley/shots/`): App Store screenshots, the CafeSignal and CommentVia sites. */
const shots: Record<string, { w: number; h: number }> = {
  lofihood: { w: 960, h: 601 },
  cafesignal: { w: 960, h: 504 },
  campuscue: { w: 540, h: 1171 },
  spotterfuel: { w: 540, h: 1169 },
  wakearc: { w: 540, h: 1173 },
  movehalo: { w: 540, h: 1173 },
  commentvia: { w: 960, h: 581 },
};

/** Sign letter colours: neon on warm lightboxes, one per house. */
const inks = ["#d6304f", "#2a3a8c", "#c2410c", "#1f6f5c", "#7c2d92", "#1d4ed8", "#3f3f46"];

export interface AlleyApp {
  id: string;
  model: string;
  label: string;
  slug: string;
  href: string;
  host: string;
  platform: string;
  description: string;
  price: string;
  note?: string;
  icon: string;
  shot: { src: string; w: number; h: number };
  house: (typeof houses)[number] & { src: string };
  ink: string;
}

export const alleyApps: AlleyApp[] = [...appLinks, ...webProducts].map((app, i) => {
  const slug = app.label.toLowerCase();
  const n = String(i + 1).padStart(2, "0");
  return {
    id: `kd-${n}`,
    model: app.model,
    label: app.label,
    slug,
    href: app.href,
    host: new URL(app.href).hostname,
    platform: app.platform,
    description: app.description,
    price: app.price,
    note: "tag" in app ? app.tag : undefined,
    icon: icons[app.label] ?? "",
    shot: { src: `/alley/shots/${slug}.webp`, ...(shots[slug] ?? { w: 540, h: 1170 }) },
    house: { ...houses[i % houses.length]!, src: `/alley/house-${n}` },
    ink: inks[i % inks.length]!,
  };
});

/** Tiny blurred composite of the hero, inlined behind the headline while the layers load. */
export const posterDataUrl =
  "data:image/webp;base64,UklGRvYAAABXRUJQVlA4IOoAAABwBgCdASogABIAPrVInUmnJCKhMAgA4BaJYgC1F5A4ECkjlyINpe21b39KWYR/epUtXvVwY8o8ZaWYUEQA/vhLs41ms2fvL0NysbfpRalVPcrfxbjd0x9qL6tt/9Mkhq7IzPOkFGOXanZ0g6n32Rsx/F8XfpN8Y3umX2IxSX3Mv3pH2mF/VXy2l+8nIvNBEE1yKRZVkc2i+w/Q2DvlW3DAO6tZccsb3ObH0sUxMb4dg8QL2tdqM+U8SzlxdHGfae02vN/oLwapsarenY3EvHYvl2vAD/9z4NeUGaBjqoBKYY2OekGWHaEAAAA=";
