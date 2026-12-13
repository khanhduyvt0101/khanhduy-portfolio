import type { AnalyticsConfig } from "./analytics";
import { appLinks, developerProjects, voiceProducts } from "./profile";

/**
 * GA4 setup of the portfolio. `id` and `siteUrl` are public values from the Worker's vars (root loader):
 * collection only starts on that exact host (lib/analytics.ts), so previews and local runs stay off.
 */
export const portfolioAnalytics = (id: string, siteUrl: string): AnalyticsConfig => ({
  id,
  host: new URL(siteUrl).hostname,
  titles: { "/": "Khanh Duy" },
  actions: Object.fromEntries([
    ...[
      ...appLinks.flatMap((app) => ["owner_showcase", "footer"].map((placement) => [app, placement] as const)),
      ...voiceProducts.map((app) => [app, "owner_showcase"] as const),
    ].map(([app, placement]) => [
      `${placement}:${app.label}`,
      {
        href: app.href,
        name: "select_content",
        params: {
          content_type: "owner_product",
          item_id: app.label.toLowerCase().replaceAll(" ", "-"),
          link_placement: placement,
        },
      },
    ]),
    ...developerProjects.map((project) => [
      `developer_showcase:${project.label}`,
      {
        href: project.href,
        name: "select_content",
        params: {
          content_type: "developer_project",
          item_id: project.label.toLowerCase().replaceAll(" ", "-"),
          link_placement: "developer_showcase",
        },
      },
    ]),
    ...["contact", "footer"].flatMap((placement) => [
      [
        `${placement}:Email`,
        {
          href: "mailto:khanhduyvt0101@gmail.com",
          name: "contact_click",
          params: { contact_method: "email", link_placement: placement },
        },
      ],
      [
        `${placement}:LinkedIn`,
        {
          href: "https://www.linkedin.com/in/buitrongkhanhduy/",
          name: "contact_click",
          params: { contact_method: "linkedin", link_placement: placement },
        },
      ],
    ]),
  ]),
});
