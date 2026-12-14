import { env } from "cloudflare:workers";
import { useLoaderData } from "react-router";
import { windowPartAt } from "~/components/mini/layout.ts";
import { Mini } from "~/components/mini/mini-page.tsx";
import { profileSameAs, profileTopics, profileUpdatedAt } from "~/lib/profile.ts";
import {
  defaultSeoDescription,
  homeImageAlt,
  homeTitle,
  pageMeta,
  serializeJsonLd,
  siteName,
  homeUrl,
  siteUrl,
  softwareApplications,
} from "~/lib/seo.ts";
import { readStatus } from "~/lib/status.ts";

/**
 * The poster of the desk (the LCP image) is chosen by the time of day in Saigon on the server, so it is preloaded
 * at high priority before the CSS and the JS: one for portrait screens, one for landscape.
 */
export const links = () => {
  const part = windowPartAt(Date.now());
  return [
    {
      rel: "preload",
      as: "image",
      href: `/mini/poster-${part}-p.avif`,
      type: "image/avif",
      media: "(max-aspect-ratio: 41/50)",
      fetchPriority: "high",
    },
    {
      rel: "preload",
      as: "image",
      href: `/mini/poster-${part}-l.avif`,
      type: "image/avif",
      media: "(min-aspect-ratio: 41/50)",
      fetchPriority: "high",
    },
  ];
};

/** The landing page: "Mini", the interactive desk (components/mini). */
export const meta = () =>
  pageMeta({
    title: homeTitle,
    description: defaultSeoDescription,
    imageAlt: homeImageAlt,
    path: "/",
  });

const profilePageId = `${siteUrl}/#profile`;
const personId = `${siteUrl}/#person`;
const websiteId = `${siteUrl}/#website`;

const homeJsonLd = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "ProfilePage",
      "@id": profilePageId,
      url: homeUrl,
      name: homeTitle,
      description: defaultSeoDescription,
      inLanguage: "en",
      dateModified: profileUpdatedAt,
      mainEntity: { "@id": personId },
      isPartOf: { "@id": websiteId },
    },
    {
      "@type": "Person",
      "@id": personId,
      name: siteName,
      alternateName: ["Bui Trong Khanh Duy", "khanhduyvt"],
      email: "mailto:khanhduyvt0101@gmail.com",
      url: homeUrl,
      description: "Indie hacker in Ho Chi Minh City who designs, builds and ships his own small, calm apps.",
      image: {
        "@type": "ImageObject",
        url: `${siteUrl}/avatar.webp`,
        contentUrl: `${siteUrl}/avatar.webp`,
        width: 1920,
        height: 1920,
        caption: "Portrait of Khanh Duy",
      },
      jobTitle: "Indie hacker",
      address: {
        "@type": "PostalAddress",
        addressLocality: "Ho Chi Minh City",
        addressCountry: "VN",
      },
      knowsAbout: profileTopics,
      sameAs: profileSameAs,
      mainEntityOfPage: { "@id": profilePageId },
    },
    {
      "@type": "WebSite",
      "@id": websiteId,
      name: homeTitle,
      alternateName: siteName,
      url: homeUrl,
      description: defaultSeoDescription,
      inLanguage: "en",
      publisher: { "@id": personId },
    },
    {
      "@type": "ItemList",
      name: "Apps by Khanh Duy",
      numberOfItems: softwareApplications().length,
      itemListElement: softwareApplications(),
    },
  ],
};

/**
 * Live status from KV (`status:v1`, pushed by the owner's status job, 60 s edge cache). `now` travels with it so the server and
 * the browser agree on staleness and on the time of day the window shows.
 */
export async function loader({ request }: { request: Request }) {
  const now = Date.now();
  const status = await readStatus(env.STATUS);
  // `?part=night` previews another time of day (QA, the share frames).
  const asked = new URL(request.url).searchParams.get("part");
  const part = asked === "dawn" || asked === "day" || asked === "dusk" || asked === "night" ? asked : windowPartAt(now);
  return { status, now, part };
}

export default function Home() {
  const { status, now, part } = useLoaderData<typeof loader>();
  return (
    <>
      <script
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD is serialized from static profile data and escapes tag starts.
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(homeJsonLd) }}
      />
      <Mini now={now} part={part} status={status} />
    </>
  );
}
