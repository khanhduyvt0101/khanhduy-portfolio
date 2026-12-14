import { appLinks, developerProjects, webProducts } from "~/lib/profile.ts";

/**
 * Every visible string of the home page (spec v3 section 3). English only, plain ASCII apart from the em dash and the
 * middle dot (`test/english-only.test.ts` fails on any Vietnamese diacritic).
 */
export const hero = {
  title: "One Mac mini. One AI agent. Seven apps.",
  /** The H1 as revealed, one masked line each; joined with spaces it is `title`. */
  lines: ["One Mac mini.", "One AI agent.", "Seven apps."],
  sub: "Duy — a one-person studio in Ho Chi Minh City.",
  cue: "Scroll to go inside.",
} as const;

/** The bay lines, by app. */
const bayLine: Record<string, { platform: string; line: string }> = {
  LofiHood: { platform: "Mac · paid", line: "Lofi that lives on your Mac." },
  CafeSignal: { platform: "Mac", line: "Know the cafe Wi-Fi before you order." },
  CampusCue: { platform: "iPhone", line: "School notices, turned into action cards." },
  SpotterFuel: { platform: "iPhone", line: "Machine taken? Get the reroute." },
  WakeArc: { platform: "iPhone + Watch", line: "Wake at the end of a cycle, not the middle." },
  MoveHalo: { platform: "iPhone + widgets", line: "Your Apple Health movement goals, always in view." },
  CommentVia: { platform: "Web · beta", line: "Instagram comment in, DM out. Invite-only." },
};

const slug = (label: string) => label.toLowerCase().replaceAll(" ", "-");

/** The seven bays, in the owner's order (KD-01..KD-07); `id` is the section anchor. */
export const homeApps = [...appLinks, ...webProducts].map((app) => ({
  id: slug(app.label),
  label: app.label,
  href: app.href,
  ...(bayLine[app.label] ?? { platform: app.platform, line: app.description }),
}));

/** Each bay's key colour (the world it is lit by; same as `scene/assets.ts`, kept here so the page needs no three.js). */
export const bayColor = ["#ff9a2e", "#3dff7a", "#4aa8ff", "#ff2d2d", "#6a52ff", "#b8ff2a", "#a046ff"] as const;

/** The closing line at dawn, a callback to the hero. */
export const exitTitle = "Seven apps. Still one Mac mini.";

/** The dawn exit: "I also work on ChatAcademia, PDF Vector, Orchestero." */
export const exitLead = "I also work on";
export const exitLine = `${exitLead} ${developerProjects.map((p) => p.label).join(", ")}.`;
