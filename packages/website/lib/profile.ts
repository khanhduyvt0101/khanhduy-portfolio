export const profileUpdatedAt = "2026-12-13T00:00:00.000Z";

/**
 * His own apps, in the owner's order (model numbers KD-01..KD-07 follow it). `price` is the
 * price chip. Never add a product he does not own (docs/PRODUCT.md).
 */
export const appLinks = [
  {
    model: "KD-01",
    label: "LofiHood",
    href: "https://lofihood.com",
    platform: "Mac",
    description: "Lofi that lives on your Mac.",
    price: "PAID",
  },
  {
    model: "KD-02",
    label: "CafeSignal",
    href: "https://cafesignal.com",
    platform: "Mac",
    description: "Know the café Wi-Fi before you order.",
    price: "FREE",
  },
  {
    model: "KD-03",
    label: "CampusCue",
    href: "https://campuscue.app",
    platform: "iPhone",
    description: "School notices, turned into action cards.",
    price: "FREE + PRO",
  },
  {
    model: "KD-04",
    label: "SpotterFuel",
    href: "https://spotterfuel.com",
    platform: "iPhone",
    description: "Machine taken? Get the reroute.",
    price: "FREE + PRO",
  },
  {
    model: "KD-05",
    label: "WakeArc",
    href: "https://wakearc.com",
    platform: "iPhone + Watch",
    description: "Wake at the end of a cycle, not the middle.",
    price: "FREE + PRO",
  },
  {
    model: "KD-06",
    label: "MoveHalo",
    href: "https://movehalo.pages.dev",
    platform: "iPhone + widgets",
    description: "Your Apple Health movement goals, always in view.",
    price: "FREE",
  },
] as const;

/** Web apps he owns; `tag` shows on the card (e.g. a beta label). */
export const webProducts = [
  {
    model: "KD-07",
    label: "CommentVia",
    href: "https://commentvia.com",
    platform: "Web",
    tag: "Beta · invite-only",
    description: "Instagram comment in, DM out. Invite-only.",
    price: "BETA",
  },
] as const;

/** Products he works on as a developer (not his own): one plain line of links, no cards. */
export const developerProjects = [
  { label: "ChatAcademia", href: "https://chatacademia.com" },
  { label: "PDF Vector", href: "https://pdfvector.com" },
  { label: "Orchestero", href: "https://orchestero.com" },
] as const;

export const profileSameAs = [
  "https://github.com/khanhduyvt0101",
  "https://www.linkedin.com/in/buitrongkhanhduy/",
  "https://x.com/khanhduyvt",
  "https://www.threads.net/@_khanhduy",
  "https://www.instagram.com/_khanhduy",
  "https://www.facebook.com/khanhduyvt0101",
  "https://strava.app.link/cPWy22txK5b",
  "https://hevy.com/user/khanhduyvt0101",
] as const;

export const profileTopics = [
  "independent software development",
  "macOS application development",
  "iOS application development",
  "web application development",
  "product design",
] as const;
