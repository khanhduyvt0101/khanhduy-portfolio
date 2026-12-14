import cafesignalIcon from "~/assets/products/cafesignal.webp";
import campuscueIcon from "~/assets/products/campuscue.webp";
import commentviaIcon from "~/assets/products/commentvia.webp";
import lofihoodIcon from "~/assets/products/lofihood.webp";
import movehaloIcon from "~/assets/products/movehalo.webp";
import spotterfuelIcon from "~/assets/products/spotterfuel.webp";
import wakearcIcon from "~/assets/products/wakearc.webp";
import { appLinks, webProducts } from "~/lib/profile.ts";

/**
 * Where an app boots when its tile is dropped on the Mac mini: Mac apps open as a window on the display, the web app
 * in a browser frame on the display, iPhone apps on the iPhone (WakeArc on the iPhone and the Watch).
 */
export type BootTarget = "mac" | "browser" | "iphone" | "iphone-watch";

export interface MiniApp {
  /** Live-status id in `status:v1` (kd-01..kd-07, the owner's order). */
  id: string;
  /** URL hash and tile id: `/#wakearc`. */
  slug: string;
  label: string;
  line: string;
  platform: string;
  /** Price chip: Paid, Free, Free + Pro, Beta. */
  price: string;
  note?: string;
  href: string;
  host: string;
  boot: BootTarget;
  icon: string;
  shot: { src: string; w: number; h: number };
  /** The app's own colour: the glow of its tile and screen. */
  tint: string;
}

const icons: Record<string, string> = {
  LofiHood: lofihoodIcon,
  CafeSignal: cafesignalIcon,
  CampusCue: campuscueIcon,
  SpotterFuel: spotterfuelIcon,
  WakeArc: wakearcIcon,
  MoveHalo: movehaloIcon,
  CommentVia: commentviaIcon,
};

/** Real screenshots (`public/mini/shots/`), sharp on a 2x screen texture: the App Store screenshots at full size
 * (LofiHood's are 1440x900; the iPhone ones 1200 wide), CafeSignal's menu-bar cover rendered at 2x from its site,
 * CommentVia's hero board at its native size. */
const shots: Record<string, { w: number; h: number }> = {
  lofihood: { w: 1440, h: 900 },
  cafesignal: { w: 2400, h: 1260 },
  campuscue: { w: 1200, h: 2600 },
  spotterfuel: { w: 1200, h: 2480 },
  wakearc: { w: 1200, h: 2608 },
  movehalo: { w: 1200, h: 2608 },
  commentvia: { w: 1015, h: 614 },
};

const boots: Record<string, BootTarget> = {
  lofihood: "mac",
  cafesignal: "mac",
  campuscue: "iphone",
  spotterfuel: "iphone",
  wakearc: "iphone-watch",
  movehalo: "iphone",
  commentvia: "browser",
};

const tints: Record<string, string> = {
  lofihood: "#ff9f6b",
  cafesignal: "#5fd0c0",
  campuscue: "#7aa2ff",
  spotterfuel: "#ff7a59",
  wakearc: "#9b8cff",
  movehalo: "#64e39a",
  commentvia: "#ff6fae",
};

const prices: Record<string, string> = { PAID: "Paid", FREE: "Free", "FREE + PRO": "Free + Pro", BETA: "Beta" };

export const miniApps: MiniApp[] = [...appLinks, ...webProducts].map((app, i) => {
  const slug = app.label.toLowerCase();
  return {
    id: `kd-${String(i + 1).padStart(2, "0")}`,
    slug,
    label: app.label,
    line: app.description,
    platform: app.platform,
    price: prices[app.price] ?? app.price,
    note: "tag" in app ? app.tag : undefined,
    href: app.href,
    host: new URL(app.href).hostname,
    boot: boots[slug] ?? "iphone",
    icon: icons[app.label] ?? "",
    shot: { src: `/mini/shots/${slug}.webp`, ...(shots[slug] ?? { w: 540, h: 1170 }) },
    tint: tints[slug] ?? "#f4f7ff",
  };
});

export const appBySlug = (slug: string): MiniApp | undefined => miniApps.find((a) => a.slug === slug);

/** Where it boots, in words (cards and the HTML list). */
export function bootsOn(app: Pick<MiniApp, "boot">): string {
  switch (app.boot) {
    case "mac":
      return "Boots on the display";
    case "browser":
      return "Opens in the browser";
    case "iphone-watch":
      return "Boots on iPhone and Watch";
    default:
      return "Boots on the iPhone";
  }
}
