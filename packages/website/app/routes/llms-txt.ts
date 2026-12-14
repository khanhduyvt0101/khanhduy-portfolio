import { hero, homeApps } from "~/components/den/copy.ts";
import { appLinks, developerProjects, profileSameAs, webProducts } from "~/lib/profile.ts";
import { defaultSeoDescription, siteName, siteUrl } from "~/lib/seo.ts";

/** Plain-text summary for AI assistants and answer engines (llmstxt.org), ported from the Next.js route. */
export function loader() {
  const lines = [
    `# ${siteName}`,
    "",
    `> ${defaultSeoDescription}`,
    "",
    `${hero.title} ${hero.sub} The home page is one scroll: a Mac mini on a desk at night, a dive through its`,
    "status LED into a corridor with one bay per app (each with its live status), and a way out at dawn.",
    "",
    "## Apps I own",
    ...[...appLinks, ...webProducts].map((app) => {
      const bay = homeApps.find((a) => a.label === app.label);
      return `- [${app.label}](${app.href}) (${bay?.platform ?? app.platform}): ${bay?.line ?? ""} ${app.description}`;
    }),
    "",
    "## I also work on",
    ...developerProjects.map((project) => `- [${project.label}](${project.href})`),
    "",
    "## Contact and profiles",
    "- Email: khanhduyvt0101@gmail.com",
    `- Website: ${siteUrl}`,
    ...profileSameAs.map((url) => `- ${url}`),
    "",
  ];
  return new Response(lines.join("\n"), {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=0, must-revalidate" },
  });
}
