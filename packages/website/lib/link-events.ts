import type { Events } from "@khanhduy-portfolio/util/events";
import { appLinks, developerProjects, webProducts } from "./profile";
import { track } from "./telemetry.ts";

type LinkEvent =
  | { name: "product_link_clicked"; props: Events["product_link_clicked"] }
  | { name: "contact_link_clicked"; props: Events["contact_link_clicked"] };

const slug = (label: string) => label.toLowerCase().replaceAll(" ", "-");

/**
 * The tracked links of the page: `data-analytics-cta` key -> the exact href and the watch event it sends. A click
 * counts only when both match, so a stale key or a changed link sends nothing. No URL, mail address or link text is
 * sent, only these fixed codes.
 */
export const linkEvents: Record<string, { href: string; event: LinkEvent }> = Object.fromEntries([
  ...[
    ...appLinks.flatMap((app) => (["owner_showcase", "footer"] as const).map((placement) => [app, placement] as const)),
    ...webProducts.flatMap((app) =>
      (["owner_showcase", "footer"] as const).map((placement) => [app, placement] as const),
    ),
  ].map(([app, placement]) => [
    `${placement}:${app.label}`,
    {
      href: app.href,
      event: {
        name: "product_link_clicked",
        props: { item_id: slug(app.label), content_type: "owner_product", placement },
      },
    },
  ]),
  ...developerProjects.map((project) => [
    `developer_showcase:${project.label}`,
    {
      href: project.href,
      event: {
        name: "product_link_clicked",
        props: { item_id: slug(project.label), content_type: "developer_project", placement: "developer_showcase" },
      },
    },
  ]),
  ...(["contact", "footer"] as const).flatMap((placement) => [
    [
      `${placement}:Email`,
      {
        href: "mailto:khanhduyvt0101@gmail.com",
        event: { name: "contact_link_clicked", props: { method: "email", placement } },
      },
    ],
    [
      `${placement}:LinkedIn`,
      {
        href: "https://www.linkedin.com/in/buitrongkhanhduy/",
        event: { name: "contact_link_clicked", props: { method: "linkedin", placement } },
      },
    ],
  ]),
]);

/** The watch event of a click, or null when the clicked element is not a known tracked link. */
export function linkEventOf(target: EventTarget | null): LinkEvent | null {
  const link = (target as Element | null)?.closest?.("a[data-analytics-cta]");
  const key = link?.getAttribute("data-analytics-cta");
  if (!key || !Object.hasOwn(linkEvents, key)) return null;
  const entry = linkEvents[key];
  return entry && link?.getAttribute("href") === entry.href ? entry.event : null;
}

/** Document click listener: sends the typed watch event of a tracked link (a no-op outside production). */
export function trackLinkClick(event: Event): void {
  const found = linkEventOf(event.target);
  if (!found) return;
  if (found.name === "product_link_clicked") track("product_link_clicked", found.props);
  else track("contact_link_clicked", found.props);
}
