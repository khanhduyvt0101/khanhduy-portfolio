import { env } from "cloudflare:workers";
import { useLoaderData } from "react-router";
import { DenPage } from "~/components/den/den-page.tsx";
import { posterUrl } from "~/components/den/film-player/urls.ts";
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
import { readStatus } from "~/lib/status.ts";

/** The landing page: one LED, one Mac mini, seven app bays (components/den). */
export const meta = () =>
  pageMeta({
    title: homeTitle,
    description: defaultSeoDescription,
    imageAlt: homeImageAlt,
    path: "/",
  });

/** The poster is the LCP image: preload the cut the media query will pick. */
export const links = () =>
  (["landscape", "portrait"] as const).map((cut) => ({
    rel: "preload",
    as: "image",
    href: posterUrl(cut),
    type: "image/avif",
    media: `(orientation: ${cut})`,
    fetchPriority: "high",
  }));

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
      alternateName: ["Bui Trong Khanh Duy", "khanhduyvt"],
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
 * Live status from KV (`status:v1`, pushed by the Mac mini, 60 s edge cache) drives each bay's LED. `now` travels
 * with it so the server and the browser agree on staleness.
 */
export async function loader() {
  const now = Date.now();
  const status = await readStatus(env.STATUS);
  return { status, now };
}

export default function Home() {
  const { status, now } = useLoaderData<typeof loader>();
  return (
    <>
      <script
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD is serialized from static profile data and escapes tag starts.
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(homeJsonLd) }}
      />
      <DenPage now={now} status={status} />
    </>
  );
}
