import { appLinks, developerProjects, profileSameAs, webProducts } from "~/lib/profile.ts";
import { defaultSeoDescription, siteName, siteUrl } from "~/lib/seo.ts";

/** Plain-text summary for AI assistants and answer engines (llmstxt.org), ported from the Next.js route. */
export function loader() {
  const lines = [
    `# ${siteName}`,
    "",
    `> ${defaultSeoDescription}`,
    "",
    "## Apps I own",
    ...appLinks.map((app) => `- [${app.label}](${app.href}) (${app.platform}): ${app.description}`),
    ...webProducts.map((app) => `- [${app.label}](${app.href}) (${app.platform}, ${app.tag}): ${app.description}`),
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
