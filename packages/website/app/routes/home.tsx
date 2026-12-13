import { env } from "cloudflare:workers";
import { useLoaderData } from "react-router";
import { HemKd } from "~/components/alley/hem.tsx";
import { appLinks, profileSameAs, profileTopics, profileUpdatedAt, webProducts } from "~/lib/profile.ts";
import {
  defaultSeoDescription,
  homeImageAlt,
  homeTitle,
  pageMeta,
  serializeJsonLd,
  siteName,
  siteUrl,
} from "~/lib/seo.ts";
import { readStatus, skyAt } from "~/lib/status.ts";

/**
 * The skyline (a CSS background, the largest paint on phones) is found only after the CSS loads; preloading it at high
 * priority keeps it ahead of the JS on slow mobile links (LCP).
 */
export const links = () => [
  {
    rel: "preload",
    as: "image",
    href: "/alley/skyline-sm.avif",
    type: "image/avif",
    media: "(max-width: 899px)",
    fetchPriority: "high",
  },
  {
    rel: "preload",
    as: "image",
    href: "/alley/skyline.avif",
    type: "image/avif",
    media: "(min-width: 900px)",
    fetchPriority: "high",
  },
];

/** The landing page: Hẻm KD, the miniature Saigon alley (components/alley). */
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
      url: siteUrl,
      name: siteName,
      description: defaultSeoDescription,
      dateModified: profileUpdatedAt,
      mainEntity: { "@id": personId },
      isPartOf: { "@id": websiteId },
    },
    {
      "@type": "Person",
      "@id": personId,
      name: siteName,
      alternateName: ["Bui Trong Khanh Duy", "Bùi Trọng Khánh Duy", "khanhduyvt"],
      email: "mailto:khanhduyvt0101@gmail.com",
      url: siteUrl,
      description: defaultSeoDescription,
      image: {
        "@type": "ImageObject",
        url: `${siteUrl}/avatar.webp`,
        contentUrl: `${siteUrl}/avatar.webp`,
        width: 1920,
        height: 1920,
        caption: "Portrait of Khanh Duy",
      },
      jobTitle: "Indie App Developer",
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
      name: siteName,
      url: siteUrl,
      description: defaultSeoDescription,
      inLanguage: "en-US",
      publisher: { "@id": personId },
    },
    {
      "@type": "ItemList",
      name: "Apps by Khanh Duy",
      itemListElement: [...appLinks, ...webProducts].map(({ href, label }, index) => ({
        "@type": "ListItem",
        position: index + 1,
        name: label,
        url: href,
      })),
    },
  ],
};

/**
 * Live status from KV (`status:v1`, pushed by the Mac mini, 60 s edge cache). `now` travels with it so the server and
 * the browser agree on staleness and the sky.
 */
export async function loader() {
  const now = Date.now();
  const status = await readStatus(env.STATUS);
  return { status, now, sky: skyAt(now) };
}

export default function Home() {
  const { status, now, sky } = useLoaderData<typeof loader>();
  return (
    <>
      <script
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD is serialized from static profile data and escapes tag starts.
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(homeJsonLd) }}
      />
      <HemKd now={now} sky={sky} status={status} />
    </>
  );
}
